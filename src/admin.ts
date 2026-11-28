// SPDX-License-Identifier: GPL-3.0-or-later
// Portal API (login or API key): fleet overview, device details, configuration, logs.
// Queries are kept cheap for the D1 free plan: the device list reads one row per device, log views read
// log chunks (one row per check-in) through the (device_id, id) index.

import { requireAccess } from "./auth";
import { logLevel } from "./device";
import { clip, Env, HttpError, json, readJson, text } from "./util";

const DAY_MS = 86400 * 1000;

const DEVICE_COLUMNS = `id, name, notes, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
    reset_reason, time_valid, interval_s, first_seen, last_seen, boot_seen, checkins, last_warning`;

interface ChunkRow {
    id: number;
    device_id: string;
    boot_id: string;
    first_seq: number;
    received_at: number;
    lines: string;
    device_name?: string;
}

interface LogLine {
    id: number; // id of the chunk: cursor for paging, shared by the lines of one check-in
    device_id: string;
    boot_id: string;
    seq: number;
    received_at: number;
    level: string;
    line: string;
    device_name?: string;
}

function expand(chunk: ChunkRow): LogLine[] {
    return chunk.lines.split("\n").map((line, i) => ({
        id: chunk.id,
        device_id: chunk.device_id,
        boot_id: chunk.boot_id,
        seq: chunk.first_seq + i,
        received_at: chunk.received_at,
        level: logLevel(line),
        line,
        ...(chunk.device_name !== undefined ? { device_name: chunk.device_name } : {}),
    }));
}

function limitParam(url: URL, fallback: number, max: number): number {
    const n = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

export async function listDevices(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const now = Date.now();
    const rows = await env.DB.prepare(
        `SELECT ${DEVICE_COLUMNS},
            CASE WHEN warn_window_start > ?1 THEN warn_window_count ELSE 0 END AS warnings_24h
         FROM devices ORDER BY last_seen DESC`,
    )
        .bind(now - DAY_MS)
        .all();
    return json({ devices: rows.results, now });
}

export async function getDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const device = await env.DB.prepare(`SELECT ${DEVICE_COLUMNS}, config, history FROM devices WHERE id = ?`)
        .bind(id)
        .first<Record<string, unknown>>();
    if (!device) {
        throw new HttpError(404, "device not found");
    }
    let config: unknown = {};
    let points: unknown[] = [];
    try {
        config = JSON.parse(String(device.config ?? "{}"));
    } catch {
        config = {};
    }
    try {
        const parsed: unknown = JSON.parse(String(device.history ?? "[]"));
        points = Array.isArray(parsed) ? parsed : [];
    } catch {
        points = [];
    }
    const history = points
        .filter((p): p is number[] => Array.isArray(p))
        .map(([at, freeHeap, rssi, uptime]) => ({ at: at * 1000, free_heap: freeHeap, rssi, uptime_s: uptime }));
    const { history: _raw, ...rest } = device;
    return json({ device: { ...rest, config }, history, now: Date.now() });
}

export async function deviceLogs(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const url = new URL(request.url);
    // limit counts chunks (one per check-in, usually several lines), capped to keep the rows read small
    const limit = limitParam(url, 300, 500);
    const before = Number.parseInt(url.searchParams.get("before") ?? "", 10);
    const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);

    if (Number.isFinite(after)) {
        const rows = await env.DB.prepare(
            "SELECT * FROM log_chunks WHERE device_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
        )
            .bind(id, after, limit)
            .all<ChunkRow>();
        return json({ logs: rows.results.flatMap(expand) });
    }
    const rows = await env.DB.prepare(
        "SELECT * FROM log_chunks WHERE device_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
    )
        .bind(id, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, limit)
        .all<ChunkRow>();
    return json({ logs: rows.results.reverse().flatMap(expand) });
}

export async function deviceLogsText(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const rows = await env.DB.prepare(
        "SELECT * FROM log_chunks WHERE device_id = ? ORDER BY id ASC",
    )
        .bind(id)
        .all<ChunkRow>();
    const body = rows.results
        .flatMap(expand)
        .map((r) => `${new Date(r.received_at).toISOString()} [${r.boot_id}] ${r.line}`)
        .join("\n");
    return text(body + "\n", 200, {
        "Content-Disposition": `attachment; filename="${id}-logs.txt"`,
    });
}

export async function searchLogs(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const url = new URL(request.url);
    const q = clip(url.searchParams.get("q") ?? "", 100);
    const level = clip(url.searchParams.get("level") ?? "", 10).toUpperCase();
    const device = clip(url.searchParams.get("device") ?? "", 32);
    const limit = limitParam(url, 200, 1000);

    // the chunk filter narrows the rows, the line filter below gives the exact result
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q) {
        where.push("c.lines LIKE ? ESCAPE '\\'");
        args.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (level === "ERROR") {
        where.push("c.level = 'ERROR'");
    } else if (level === "WARN") {
        where.push("c.level IN ('WARN','ERROR')");
    }
    if (device) {
        where.push("c.device_id = ?");
        args.push(device);
    }
    const sql = `SELECT c.*, d.name AS device_name FROM log_chunks c LEFT JOIN devices d ON d.id = c.device_id
                 ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY c.id DESC LIMIT ?`;
    const rows = await env.DB.prepare(sql)
        .bind(...args, limit)
        .all<ChunkRow>();

    const needle = q.toLowerCase();
    const wanted = (l: string): boolean =>
        level === "WARN" ? l === "WARN" || l === "ERROR" : level === "INFO" || level === "ERROR" ? l === level : true;
    const lines: LogLine[] = [];
    for (const chunk of rows.results) {
        for (const line of expand(chunk).reverse()) {
            if ((!needle || line.line.toLowerCase().includes(needle)) && wanted(line.level)) {
                lines.push(line);
            }
        }
        if (lines.length >= limit) {
            break;
        }
    }
    return json({ logs: lines.slice(0, limit) });
}

export async function updateDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    const body = await readJson<{ name?: unknown; notes?: unknown }>(request, 8 * 1024);
    const result = await env.DB.prepare(
        "UPDATE devices SET name = COALESCE(?, name), notes = COALESCE(?, notes) WHERE id = ?",
    )
        .bind(
            typeof body.name === "string" ? clip(body.name, 64).trim() : null,
            typeof body.notes === "string" ? clip(body.notes, 2000) : null,
            id,
        )
        .run();
    if (result.meta.changes !== 1) {
        throw new HttpError(404, "device not found");
    }
    return json({ ok: true });
}

export async function deleteDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    await env.DB.batch([
        env.DB.prepare("DELETE FROM log_chunks WHERE device_id = ?").bind(id),
        env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
}

export async function fleetStats(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const now = Date.now();
    const [totals, firmware, resets, chunks] = await env.DB.batch([
        env.DB.prepare(
            `SELECT COUNT(*) AS devices,
                    COALESCE(SUM(CASE WHEN last_seen > ?1 - interval_s * 2500 THEN 1 ELSE 0 END), 0) AS online,
                    MIN(free_heap) AS min_free_heap, AVG(free_heap) AS avg_free_heap, MIN(rssi) AS min_rssi,
                    COALESCE(SUM(CASE WHEN warn_window_start > ?1 - ?2 THEN warn_window_count ELSE 0 END), 0)
                        AS warnings_24h,
                    COALESCE(SUM(86400 / MAX(interval_s, 1)), 0) AS expected_checkins_per_day
             FROM devices`,
        ).bind(now, DAY_MS),
        env.DB.prepare("SELECT fw, COUNT(*) AS devices FROM devices GROUP BY fw ORDER BY devices DESC"),
        env.DB.prepare(
            "SELECT reset_reason, COUNT(*) AS devices FROM devices GROUP BY reset_reason ORDER BY devices DESC",
        ),
        env.DB.prepare(
            "SELECT level, COUNT(*) AS chunks, SUM(n) AS lines FROM log_chunks WHERE received_at > ? GROUP BY level",
        ).bind(now - DAY_MS),
    ]);
    return json({
        now,
        totals: totals.results[0] ?? {},
        firmware: firmware.results,
        reset_reasons: resets.results,
        // grouped by the highest level of a chunk (the lines of one check-in)
        log_chunks_24h: chunks.results,
    });
}
