// SPDX-License-Identifier: GPL-3.0-or-later
// Open device endpoint: clocks report their state, their configuration (without secrets) and new log lines.
//
// Kept cheap: a check-in costs one read (the device row) and one transaction with one or two writes (the device
// row and, when there are new log lines, one log chunk).

import type { Statement } from "./db";
import { clip, Env, HttpError, intVar, json, optInt, readJson, sha256Hex } from "./util";

const MAX_BODY = 32 * 1024;
const MAX_LINES = 100;
const MAX_LINE_LEN = 300;
const MAX_CONFIG_LEN = 8 * 1024;
const MIN_SECONDS_BETWEEN_CHECKINS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const ID_RE = /^gc-[0-9a-f]{6,12}$/;
const KEY_RE = /^[0-9a-f]{32,64}$/;
const BOOT_RE = /^[0-9a-f]{1,16}$/;
const SECRET_KEY_RE = /pass|token|secret|key|psk/i;
const LEVEL_RANK: Record<string, number> = { "": 0, DEBUG: 1, INFO: 2, WARN: 3, ERROR: 4 };

export interface CheckinBody {
    id?: unknown;
    key?: unknown;
    boot_id?: unknown;
    mac?: unknown;
    model?: unknown;
    fw?: unknown;
    ip?: unknown;
    ssid?: unknown;
    rssi?: unknown;
    uptime_s?: unknown;
    free_heap?: unknown;
    max_block?: unknown;
    reset_reason?: unknown;
    time_valid?: unknown;
    config?: unknown;
    log_seq?: unknown;
    logs?: unknown;
}

/** Remove anything that looks like a secret, recursively (the firmware never sends secrets, this is a safety net). */
export function scrubConfig(value: unknown, depth = 0): unknown {
    if (depth > 6) {
        return null;
    }
    if (Array.isArray(value)) {
        return value.slice(0, 50).map((v) => scrubConfig(v, depth + 1));
    }
    if (value !== null && typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 100)) {
            out[k] = SECRET_KEY_RE.test(k) ? "***" : scrubConfig(v, depth + 1);
        }
        return out;
    }
    if (typeof value === "string") {
        return value.slice(0, 256);
    }
    return typeof value === "number" || typeof value === "boolean" ? value : null;
}

export function logLevel(line: string): string {
    const m = /\((DEBUG|INFO|WARN|ERROR)\)/.exec(line);
    return m ? m[1] : "";
}

/** highest level of a set of lines ('' when none carries a level) */
export function chunkLevel(levels: string[]): string {
    let best = "";
    for (const level of levels) {
        if ((LEVEL_RANK[level] ?? 0) > (LEVEL_RANK[best] ?? 0)) {
            best = level;
        }
    }
    return best;
}

export type HistoryPoint = [number, number | null, number | null, number | null]; // [unix s, free_heap, rssi, uptime_s]

/**
 * Check-in history kept in the device row: at most one point per `stepS`, only the last `windowS`.
 * Returns null when nothing changes (the row keeps its history).
 */
export function appendHistory(
    raw: string | null | undefined,
    point: HistoryPoint,
    stepS: number,
    windowS: number,
): string | null {
    let history: HistoryPoint[] = [];
    try {
        const parsed: unknown = JSON.parse(raw ?? "[]");
        if (Array.isArray(parsed)) {
            history = parsed.filter((p): p is HistoryPoint => Array.isArray(p) && typeof p[0] === "number");
        }
    } catch {
        history = [];
    }
    if (history.length > 0 && point[0] - history[history.length - 1][0] < stepS) {
        return null;
    }
    history.push(point);
    const cutoff = point[0] - windowS;
    return JSON.stringify(history.filter((p) => p[0] > cutoff));
}

/** Rolling count of warning/error lines: a window starts with a warning and lasts 24 h. Returns [start, count]. */
export function warnWindow(start: number, count: number, newWarnings: number, now: number): [number, number] {
    if (newWarnings === 0) {
        return [start, count];
    }
    return now - start > DAY_MS ? [now, newWarnings] : [start, count + newWarnings];
}

interface ExistingDevice {
    key_hash: string;
    last_seen: number;
    boot_id: string;
    log_next: number;
    last_warning: number;
    warn_window_start: number;
    warn_window_count: number;
    history: string;
}

export async function handleCheckin(request: Request, env: Env): Promise<Response> {
    const body = await readJson<CheckinBody>(request, MAX_BODY);

    const id = typeof body.id === "string" ? body.id.toLowerCase() : "";
    const key = typeof body.key === "string" ? body.key.toLowerCase() : "";
    const bootId = typeof body.boot_id === "string" ? body.boot_id.toLowerCase() : "";
    if (!ID_RE.test(id) || !KEY_RE.test(key) || !BOOT_RE.test(bootId)) {
        throw new HttpError(400, "invalid id, key or boot_id");
    }

    const now = Date.now();
    const keyHash = await sha256Hex(key);
    const existing = await env.DB.prepare(
        `SELECT key_hash, last_seen, boot_id, log_next, last_warning, warn_window_start, warn_window_count, history
         FROM devices WHERE id = ?`,
    )
        .bind(id)
        .first<ExistingDevice>();

    if (existing) {
        if (existing.key_hash !== keyHash) {
            // trust on first use: another key for a known id is refused (delete the device in the portal to re-bind)
            throw new HttpError(403, "device key does not match");
        }
        if (now - existing.last_seen < MIN_SECONDS_BETWEEN_CHECKINS * 1000) {
            return json({ ok: false, error: "too many requests" }, 429, { "Retry-After": "10" });
        }
    } else {
        const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM devices").first<{ n: number }>();
        if ((count?.n ?? 0) >= intVar(env.MAX_DEVICES, 500)) {
            throw new HttpError(429, "device limit reached");
        }
    }

    let config = "{}";
    if (body.config !== undefined) {
        config = JSON.stringify(scrubConfig(body.config));
        if (config.length > MAX_CONFIG_LEN) {
            config = JSON.stringify({ error: "config too large" });
        }
    }

    const interval = intVar(env.CHECKIN_INTERVAL_S, 900);
    // set by the reverse proxy (nginx: proxy_set_header X-Real-IP $remote_addr)
    const publicIp = clip(request.headers.get("X-Real-IP") ?? "", 64);
    const sameBoot = existing !== null && existing.boot_id === bootId;

    // log lines of this check-in become one chunk; lines stored before (re-sent after a lost response) are skipped
    let ackSeq: number | null = null;
    let logNext = sameBoot && existing ? existing.log_next : 0;
    const chunkLines: string[] = [];
    const chunkLevels: string[] = [];
    let chunkFirst = 0;
    const firstSeq = optInt(body.log_seq);
    if (Array.isArray(body.logs) && firstSeq !== null && firstSeq >= 0) {
        const lines = body.logs.slice(0, MAX_LINES);
        lines.forEach((raw, i) => {
            const seq = firstSeq + i;
            const line = clip(raw, MAX_LINE_LEN).replace(/[\r\n]+/g, " ");
            if (seq < logNext || line.length === 0) {
                return;
            }
            if (chunkLines.length === 0) {
                chunkFirst = seq;
            }
            chunkLines.push(line);
            chunkLevels.push(logLevel(line));
        });
        ackSeq = firstSeq + lines.length;
        logNext = Math.max(logNext, ackSeq);
    }

    const warnings = chunkLevels.filter((l) => l === "WARN" || l === "ERROR").length;
    const [windowStart, windowCount] = warnWindow(
        existing?.warn_window_start ?? 0,
        existing?.warn_window_count ?? 0,
        warnings,
        now,
    );
    const history = appendHistory(
        existing?.history,
        [Math.floor(now / 1000), optInt(body.free_heap), optInt(body.rssi), optInt(body.uptime_s)],
        intVar(env.HISTORY_STEP_S, 840),
        intVar(env.HISTORY_HOURS, 48) * 3600,
    );

    const statements: Statement[] = [
        env.DB.prepare(
            `INSERT INTO devices (id, key_hash, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
                                  reset_reason, time_valid, boot_id, interval_s, config, first_seen, last_seen, boot_seen,
                                  checkins, log_next, last_warning, warn_window_start, warn_window_count, history)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18, ?18, 1,
                     ?21, ?22, ?23, ?24, COALESCE(?25, '[]'))
             ON CONFLICT (id) DO UPDATE SET
                mac = ?3, model = ?4, fw = ?5, ip = ?6, public_ip = ?7, ssid = ?8, rssi = ?9, uptime_s = ?10,
                free_heap = ?11, max_block = ?12, reset_reason = ?13, time_valid = ?14, boot_id = ?15,
                interval_s = ?16, config = CASE WHEN ?19 = 1 THEN ?17 ELSE devices.config END, last_seen = ?18,
                boot_seen = CASE WHEN ?20 = 1 THEN ?18 ELSE devices.boot_seen END, checkins = devices.checkins + 1,
                log_next = ?21, last_warning = ?22, warn_window_start = ?23, warn_window_count = ?24,
                history = COALESCE(?25, devices.history)`,
        ).bind(
            id,
            keyHash,
            clip(body.mac, 32),
            clip(body.model, 64),
            clip(body.fw, 64),
            clip(body.ip, 64),
            publicIp,
            clip(body.ssid, 64),
            optInt(body.rssi),
            optInt(body.uptime_s),
            optInt(body.free_heap),
            optInt(body.max_block),
            clip(body.reset_reason, 64),
            body.time_valid === true ? 1 : 0,
            bootId,
            interval,
            config,
            now,
            body.config !== undefined ? 1 : 0,
            sameBoot ? 0 : 1,
            logNext,
            warnings > 0 ? now : (existing?.last_warning ?? 0),
            windowStart,
            windowCount,
            history,
        ),
    ];
    if (chunkLines.length > 0) {
        statements.push(
            env.DB.prepare(
                `INSERT INTO log_chunks (device_id, boot_id, first_seq, n, received_at, level, lines)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
            ).bind(id, bootId, chunkFirst, chunkLines.length, now, chunkLevel(chunkLevels), chunkLines.join("\n")),
        );
    }
    await env.DB.batch(statements);

    return json({
        ok: true,
        interval_s: interval,
        log_interval_s: intVar(env.LOG_INTERVAL_S, 60),
        ack_seq: ackSeq,
        accepted: chunkLines.length,
        server_time: Math.floor(now / 1000),
    });
}

/**
 * Daily clean-up (timer in server.ts). Log chunks are kept by severity (the highest level in the chunk): INFO and below
 * for LOG_RETENTION_INFO_DAYS, warnings for LOG_RETENTION_WARN_DAYS, errors for LOG_RETENTION_ERROR_DAYS, and
 * never more than LOG_MAX_CHUNKS_PER_DEVICE per device.
 */
export async function pruneData(env: Env): Promise<void> {
    const now = Date.now();
    const info = now - intVar(env.LOG_RETENTION_INFO_DAYS, 7) * DAY_MS;
    const warn = now - intVar(env.LOG_RETENTION_WARN_DAYS, 30) * DAY_MS;
    const error = now - intVar(env.LOG_RETENTION_ERROR_DAYS, 90) * DAY_MS;
    const maxChunks = intVar(env.LOG_MAX_CHUNKS_PER_DEVICE, 3000);

    await env.DB.batch([
        env.DB.prepare(
            `DELETE FROM log_chunks WHERE received_at < ?1 AND
                (level NOT IN ('WARN', 'ERROR') OR (level = 'WARN' AND received_at < ?2) OR received_at < ?3)`,
        ).bind(info, warn, error),
        env.DB.prepare(
            `DELETE FROM log_chunks WHERE id IN (
                SELECT id FROM (
                    SELECT id, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY id DESC) AS rn FROM log_chunks
                ) ranked WHERE rn > ?)`,
        ).bind(maxChunks),
        env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
        env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
        env.DB.prepare("DELETE FROM enroll_tokens WHERE expires_at IS NOT NULL AND expires_at < ?").bind(now - DAY_MS),
    ]);
}
