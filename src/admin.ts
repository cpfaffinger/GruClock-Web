// SPDX-License-Identifier: GPL-3.0-or-later
// Portal API (login or API key): fleet overview, device details, configuration, logs.
// Queries are kept cheap: the device list reads one row per device, log views read log chunks (one row per
// check-in) through the (device_id, id) index.

import { requireAccess } from "./auth";
import { MAX_CHANGE_BYTES, validateClockSettings, type ClockSettings } from "./clockconfig";
import { logLevel } from "./device";
import { clip, Env, HttpError, json, readJson, text } from "./util";

const DAY_MS = 86400 * 1000;

const DEVICE_COLUMNS = `id, name, notes, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
    reset_reason, time_valid, interval_s, first_seen, last_seen, boot_seen, checkins, last_warning, remote_config,
    config_rev, config_device_rev, config_result, config_requested_at, config_applied_at, config_reported_at,
    config_wanted, config_key IS NOT NULL AS config_key_set, locate_until, locate_s`;

function parseJson(raw: unknown, fallback: unknown): unknown {
    if (raw === null || raw === undefined) {
        return fallback;
    }
    try {
        return JSON.parse(String(raw));
    } catch {
        return fallback;
    }
}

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

type HistoryRow = [atMs: number, freeHeap: number, rssi: number, uptimeS: number];

/** check-in history from the device row ([seconds, heap, rssi, uptime] points), at most one point per `stepS` */
function historyRows(raw: unknown, stepS = 0): HistoryRow[] {
    const parsed = parseJson(raw, []);
    const points = (Array.isArray(parsed) ? parsed : []).filter(
        (p): p is number[] => Array.isArray(p) && typeof p[0] === "number",
    );
    const rows: HistoryRow[] = [];
    let lastAt = -Infinity;
    points.forEach((p, i) => {
        if (p[0] - lastAt >= stepS || i === points.length - 1) {
            rows.push([p[0] * 1000, p[1], p[2], p[3]]);
            lastAt = p[0];
        }
    });
    return rows;
}

/** the device list carries a thinned-out history (one point per 15 min) for the small charts in each row */
const LIST_HISTORY_STEP_S = 15 * 60;

export async function listDevices(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "read");
    const now = Date.now();
    const rows = await env.DB.prepare(
        `SELECT ${DEVICE_COLUMNS}, config_pending IS NOT NULL AS config_pending_set,
            CASE WHEN warn_window_start > ?1 THEN warn_window_count ELSE 0 END AS warnings_24h, history
         FROM devices ORDER BY last_seen DESC`,
    )
        .bind(now - DAY_MS)
        .all<Record<string, unknown>>();
    const devices = rows.results.map(({ history, ...device }) => ({
        ...device,
        history: historyRows(history, LIST_HISTORY_STEP_S),
    }));
    return json({ devices, now });
}

export async function getDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "read");
    const device = await env.DB.prepare(
        `SELECT ${DEVICE_COLUMNS}, config, config_pending, history FROM devices WHERE id = ?`,
    )
        .bind(id)
        .first<Record<string, unknown>>();
    if (!device) {
        throw new HttpError(404, "device not found");
    }
    const config = parseJson(device.config, {});
    const pending = parseJson(device.config_pending, null);
    const history = historyRows(device.history).map(([at, freeHeap, rssi, uptime]) => ({
        at,
        free_heap: freeHeap,
        rssi,
        uptime_s: uptime,
    }));
    const { history: _raw, ...rest } = device;
    return json({ device: { ...rest, config, config_pending: pending }, history, now: Date.now() });
}

interface QueueRow {
    remote_config: boolean;
    config_pending: string | null;
    config_rev: number;
    config_device_rev: number;
}

/**
 * Queue a change of the clock settings for one device. Not yet fetched changes are merged (newer values win); the
 * clock gets the merged change with its next check-in. Returns the new revision.
 */
async function queueChange(env: Env, id: string, settings: ClockSettings): Promise<number> {
    const row = await env.DB.prepare(
        "SELECT remote_config, config_pending, config_rev, config_device_rev FROM devices WHERE id = ?",
    )
        .bind(id)
        .first<QueueRow>();
    if (!row) {
        throw new HttpError(404, `device not found: ${id}`);
    }
    if (!row.remote_config) {
        throw new HttpError(409, `${id}: the firmware of this clock cannot be configured from the portal yet`);
    }
    const merged = { ...(parseJson(row.config_pending, {}) as ClockSettings), ...settings };
    const data = JSON.stringify(merged);
    if (Buffer.byteLength(data) > MAX_CHANGE_BYTES) {
        throw new HttpError(400, "change too large for the clock (max 1 KB)");
    }
    // newer than anything the clock has seen (its counter survives a re-created device row)
    const rev = Math.max(row.config_rev, row.config_device_rev) + 1;
    await env.DB.prepare(
        `UPDATE devices SET config_pending = ?, config_rev = ?, config_requested_at = ?, config_result = ''
         WHERE id = ?`,
    )
        .bind(data, rev, Date.now(), id)
        .run();
    return rev;
}

export async function setDeviceConfig(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    const settings = validateClockSettings(await readJson<unknown>(request, 8 * 1024));
    const rev = await queueChange(env, id, settings);
    return json({ ok: true, rev });
}

/** the same change for several clocks: {"devices": ["gc-…", …] | "all", "settings": {…}} */
export async function setFleetConfig(request: Request, env: Env): Promise<Response> {
    await requireAccess(request, env, "write");
    const body = await readJson<{ devices?: unknown; settings?: unknown }>(request, 64 * 1024);
    const settings = validateClockSettings(body.settings);
    let ids: string[];
    if (body.devices === "all") {
        const rows = await env.DB.prepare("SELECT id FROM devices WHERE remote_config ORDER BY id").all<{ id: string }>();
        ids = rows.results.map((r) => r.id);
    } else if (Array.isArray(body.devices) && body.devices.every((d) => typeof d === "string")) {
        ids = [...new Set(body.devices as string[])].slice(0, 500);
    } else {
        throw new HttpError(400, 'devices: list of device ids or "all"');
    }
    const queued: { id: string; rev: number }[] = [];
    const failed: { id: string; error: string }[] = [];
    for (const id of ids) {
        try {
            queued.push({ id, rev: await queueChange(env, id, settings) });
        } catch (e) {
            failed.push({ id, error: e instanceof Error ? e.message : String(e) });
        }
    }
    return json({ ok: failed.length === 0, queued, failed });
}

export async function cancelDeviceConfig(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    const result = await env.DB.prepare("UPDATE devices SET config_pending = NULL, config_result = '' WHERE id = ?")
        .bind(id)
        .run();
    if (result.meta.changes !== 1) {
        throw new HttpError(404, "device not found");
    }
    return json({ ok: true });
}

const LOCATE_MAX_S = 3600;

/** locate a clock: {"seconds": 1..3600} (default 300), 0 switches it off */
export async function locateDevice(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    const body = await readJson<{ seconds?: unknown }>(request, 1024);
    const seconds = body.seconds === undefined ? 300 : body.seconds;
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 0 || seconds > LOCATE_MAX_S) {
        throw new HttpError(400, `seconds: 0 (off) .. ${LOCATE_MAX_S}`);
    }
    const row = await env.DB.prepare("SELECT locate_s FROM devices WHERE id = ?")
        .bind(id)
        .first<{ locate_s: number | null }>();
    if (!row) {
        throw new HttpError(404, "device not found");
    }
    if (row.locate_s === null && seconds > 0) {
        throw new HttpError(409, "the firmware of this clock cannot be located yet");
    }
    const until = seconds > 0 ? Date.now() + seconds * 1000 : 0;
    await env.DB.prepare("UPDATE devices SET locate_until = ? WHERE id = ?").bind(until, id).run();
    return json({ ok: true, locate_until: until });
}

/** ask the clock to send its configuration with the next check-in */
export async function requestDeviceConfig(request: Request, env: Env, id: string): Promise<Response> {
    await requireAccess(request, env, "write");
    const result = await env.DB.prepare("UPDATE devices SET config_wanted = TRUE WHERE id = ?").bind(id).run();
    if (result.meta.changes !== 1) {
        throw new HttpError(404, "device not found");
    }
    return json({ ok: true });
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
        where.push("c.lines ILIKE ? ESCAPE '\\'");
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
                    COALESCE(SUM(86400 / GREATEST(interval_s, 1)), 0) AS expected_checkins_per_day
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
