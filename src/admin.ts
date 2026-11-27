// SPDX-License-Identifier: GPL-3.0-or-later
// Portal API (login required): fleet overview, device details, configuration, logs.

import { requireAccess } from "./auth";
import { clip, Env, HttpError, json, readJson, text } from "./util";

const DEVICE_COLUMNS = `id, name, notes, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
    reset_reason, time_valid, interval_s, first_seen, last_seen, boot_seen, checkins`;

interface LogRow {
    id: number;
    device_id: string;
    boot_id: string;
    seq: number;
    received_at: number;
    level: string;
    line: string;
}

function limitParam(url: URL, fallback: number, max: number): number {
    const n = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

export async function listDevices(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const rows = await env.DB.prepare(
        `SELECT ${DEVICE_COLUMNS},
            (SELECT COUNT(*) FROM logs l WHERE l.device_id = d.id AND l.level IN ('WARN','ERROR')
                AND l.received_at > ?1) AS warnings_24h
         FROM devices d ORDER BY last_seen DESC`,
    )
        .bind(Date.now() - 86400 * 1000)
        .all();
    return json({ devices: rows.results, now: Date.now() });
}

export async function getDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const device = await env.DB.prepare(`SELECT ${DEVICE_COLUMNS}, config FROM devices WHERE id = ?`)
        .bind(id)
        .first<Record<string, unknown>>();
    if (!device) {
        throw new HttpError(404, "device not found");
    }
    const history = await env.DB.prepare(
        "SELECT at, uptime_s, free_heap, rssi FROM checkins WHERE device_id = ? AND at > ? ORDER BY at",
    )
        .bind(id, Date.now() - 2 * 86400 * 1000)
        .all();
    let config: unknown = {};
    try {
        config = JSON.parse(String(device.config ?? "{}"));
    } catch {
        config = {};
    }
    return json({ device: { ...device, config }, history: history.results, now: Date.now() });
}

export async function deviceLogs(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const url = new URL(request.url);
    const limit = limitParam(url, 300, 2000);
    const before = Number.parseInt(url.searchParams.get("before") ?? "", 10);
    const after = Number.parseInt(url.searchParams.get("after") ?? "", 10);

    let rows;
    if (Number.isFinite(after)) {
        rows = await env.DB.prepare(
            "SELECT * FROM logs WHERE device_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
        )
            .bind(id, after, limit)
            .all<LogRow>();
        return json({ logs: rows.results });
    }
    rows = await env.DB.prepare(
        "SELECT * FROM logs WHERE device_id = ? AND id < ? ORDER BY id DESC LIMIT ?",
    )
        .bind(id, Number.isFinite(before) ? before : Number.MAX_SAFE_INTEGER, limit)
        .all<LogRow>();
    return json({ logs: rows.results.reverse() });
}

export async function deviceLogsText(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const rows = await env.DB.prepare(
        "SELECT received_at, boot_id, line FROM logs WHERE device_id = ? ORDER BY id ASC",
    )
        .bind(id)
        .all<LogRow>();
    const body = rows.results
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

    const where: string[] = [];
    const args: (string | number)[] = [];
    if (q) {
        where.push("line LIKE ? ESCAPE '\\'");
        args.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (["INFO", "WARN", "ERROR"].includes(level)) {
        where.push(level === "WARN" ? "level IN ('WARN','ERROR')" : "level = ?");
        if (level !== "WARN") {
            args.push(level);
        }
    }
    if (device) {
        where.push("device_id = ?");
        args.push(device);
    }
    const sql = `SELECT l.*, d.name AS device_name FROM logs l LEFT JOIN devices d ON d.id = l.device_id
                 ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY l.id DESC LIMIT ?`;
    const rows = await env.DB.prepare(sql)
        .bind(...args, limit)
        .all();
    return json({ logs: rows.results });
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
        env.DB.prepare("DELETE FROM logs WHERE device_id = ?").bind(id),
        env.DB.prepare("DELETE FROM checkins WHERE device_id = ?").bind(id),
        env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(id),
    ]);
    return json({ ok: true });
}

export async function fleetStats(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const now = Date.now();
    const day = 86400 * 1000;
    const [totals, firmware, resets, levels] = await env.DB.batch([
        env.DB.prepare(
            `SELECT COUNT(*) AS devices,
                    COALESCE(SUM(CASE WHEN last_seen > ?1 - interval_s * 2500 THEN 1 ELSE 0 END), 0) AS online,
                    MIN(free_heap) AS min_free_heap, AVG(free_heap) AS avg_free_heap, MIN(rssi) AS min_rssi
             FROM devices`,
        ).bind(now),
        env.DB.prepare("SELECT fw, COUNT(*) AS devices FROM devices GROUP BY fw ORDER BY devices DESC"),
        env.DB.prepare(
            "SELECT reset_reason, COUNT(*) AS devices FROM devices GROUP BY reset_reason ORDER BY devices DESC",
        ),
        env.DB.prepare("SELECT level, COUNT(*) AS lines FROM logs WHERE received_at > ? GROUP BY level").bind(
            now - day,
        ),
    ]);
    return json({
        now,
        totals: totals.results[0] ?? {},
        firmware: firmware.results,
        reset_reasons: resets.results,
        log_levels_24h: levels.results,
    });
}
