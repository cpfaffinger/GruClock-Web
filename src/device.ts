// SPDX-License-Identifier: GPL-3.0-or-later
// Open device endpoint: clocks report their state, their configuration (without secrets) and new log lines, and
// pick up configuration changes queued in the portal.
//
// Kept cheap: a check-in costs one read (the device row) and one transaction with one to three writes (the device
// row, the remote-configuration state and, when there are new log lines, one log chunk).
//
// Remote configuration (firmware that sends "remote_config"): the clocks talk plain HTTP, so a change is signed.
// The portal sends each clock a random key once ("config_key", trust on first use; a clock that already holds one
// ignores it). A queued change goes out as {rev, data, mac} with mac = HMAC-SHA256(key, "<id>\n<rev>\n<data>"); the
// clock applies it only when the signature matches and rev is newer than the last applied one, then reports
// {rev, result, result_rev} with its next check-in.

import { createHmac, randomBytes } from "node:crypto";
import type { Statement } from "./db";
import { clip, Env, HttpError, intVar, json, optInt, readJson, sha256Hex } from "./util";

const MAX_BODY = 32 * 1024;
const MAX_LINES = 100;
const MAX_LINE_LEN = 300;
const MAX_CONFIG_LEN = 8 * 1024;
const MIN_SECONDS_BETWEEN_CHECKINS = 2; // a clock checks in again after 3 s to report a configuration change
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
    remote_config?: unknown;
    locate_s?: unknown;
}

/** while a clock is located it checks in this often, so switching it off takes effect quickly */
const LOCATE_INTERVAL_S = 10;

/** what a clock with remote configuration reports about it */
interface RemoteState {
    key: boolean; // holds a signing key
    rev: number; // newest change revision handled
    result: string; // result of the newest change received
    resultRev: number; // revision that result belongs to
}

function remoteState(raw: unknown): RemoteState | null {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
    }
    const r = raw as Record<string, unknown>;
    const rev = optInt(r.rev);
    const resultRev = optInt(r.result_rev);
    return {
        key: r.key === true,
        rev: rev !== null && rev >= 0 ? rev : 0,
        result: clip(r.result, 200),
        resultRev: resultRev !== null && resultRev >= 0 ? resultRev : 0,
    };
}

export function configMac(key: string, id: string, rev: number, data: string): string {
    return createHmac("sha256", key).update(`${id}\n${rev}\n${data}`, "utf8").digest("hex");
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
    config_key: string | null;
    config_pending: string | null;
    config_rev: number;
    config_reported_at: number;
    config_wanted: boolean;
    locate_until: number;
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
        `SELECT key_hash, last_seen, boot_id, log_next, last_warning, warn_window_start, warn_window_count, history,
                config_key, config_pending, config_rev, config_reported_at, config_wanted, locate_until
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

    // locate (firmware that reports locate_s): seconds the portal still wants the clock to show the locate screen
    const locateCapable = typeof body.locate_s === "number";
    const locateLeft = Math.max(0, Math.ceil(((existing?.locate_until ?? 0) - now) / 1000));
    // while the clock is located (from here or on the clock) it checks in faster, so switching off takes effect soon
    const located = locateLeft > 0 || (optInt(body.locate_s) ?? 0) > 0;
    const interval = Math.min(intVar(env.CHECKIN_INTERVAL_S, 60), located ? LOCATE_INTERVAL_S : Infinity);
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
        intVar(env.HISTORY_STEP_S, 300),
        intVar(env.HISTORY_HOURS, 48) * 3600,
    );

    const statements: Statement[] = [
        env.DB.prepare(
            `INSERT INTO devices (id, key_hash, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
                                  reset_reason, time_valid, boot_id, interval_s, config, first_seen, last_seen, boot_seen,
                                  checkins, log_next, last_warning, warn_window_start, warn_window_count, history,
                                  config_reported_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18, ?18, 1,
                     ?21, ?22, ?23, ?24, COALESCE(?25, '[]'), CASE WHEN ?19 = 1 THEN ?18 ELSE 0 END)
             ON CONFLICT (id) DO UPDATE SET
                mac = ?3, model = ?4, fw = ?5, ip = ?6, public_ip = ?7, ssid = ?8, rssi = ?9, uptime_s = ?10,
                free_heap = ?11, max_block = ?12, reset_reason = ?13, time_valid = ?14, boot_id = ?15,
                interval_s = ?16, config = CASE WHEN ?19 = 1 THEN ?17 ELSE devices.config END, last_seen = ?18,
                boot_seen = CASE WHEN ?20 = 1 THEN ?18 ELSE devices.boot_seen END, checkins = devices.checkins + 1,
                log_next = ?21, last_warning = ?22, warn_window_start = ?23, warn_window_count = ?24,
                history = COALESCE(?25, devices.history),
                config_reported_at = CASE WHEN ?19 = 1 THEN ?18 ELSE devices.config_reported_at END,
                config_wanted = CASE WHEN ?19 = 1 THEN FALSE ELSE devices.config_wanted END`,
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
    // remote configuration: hand out the signing key, send a queued change, take over the clock's result
    const remote = remoteState(body.remote_config);
    const reply: Record<string, unknown> = {};
    if (remote) {
        let issuedKey: string | null = null;
        if (!remote.key) {
            // the clock holds no key (new, or its portal URL was changed): it accepts the first one it gets
            issuedKey = randomBytes(16).toString("hex");
            reply.config_key = issuedKey;
        }
        const pending = existing?.config_pending ?? null;
        const rev = existing?.config_rev ?? 0;
        if (pending !== null && remote.rev < rev) {
            const key = issuedKey ?? existing?.config_key ?? null;
            if (key !== null) {
                reply.config_set = { rev, data: pending, mac: configMac(key, id, rev, pending) };
            }
        }
        const appliedResult = remote.result && remote.resultRev === remote.rev ? remote.result : "ok";
        statements.push(
            env.DB.prepare(
                `UPDATE devices SET remote_config = TRUE, config_device_rev = ?2,
                    config_key = COALESCE(?3, config_key),
                    config_result = CASE
                        WHEN config_pending IS NOT NULL AND config_rev <= ?2 THEN ?4
                        WHEN config_pending IS NOT NULL AND config_rev = ?5 AND ?6 <> '' THEN ?6
                        ELSE config_result END,
                    config_applied_at = CASE
                        WHEN config_pending IS NOT NULL AND config_rev <= ?2 THEN ?7 ELSE config_applied_at END,
                    config_pending = CASE WHEN config_rev <= ?2 THEN NULL ELSE config_pending END
                 WHERE id = ?1`,
            ).bind(id, remote.rev, issuedKey, appliedResult, remote.resultRev, remote.result, now),
        );
    }
    if (locateCapable) {
        reply.locate_s = locateLeft;
        statements.push(
            env.DB.prepare("UPDATE devices SET locate_s = ? WHERE id = ?").bind(
                Math.max(0, Math.min(optInt(body.locate_s) ?? 0, 86400)),
                id,
            ),
        );
    }
    // ask for the configuration when the portal has none (device re-created) or the operator wants a fresh copy
    if (body.config === undefined && (!existing || existing.config_reported_at === 0 || existing.config_wanted)) {
        reply.send_config = true;
    }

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
        log_interval_s: intVar(env.LOG_INTERVAL_S, 15),
        ack_seq: ackSeq,
        accepted: chunkLines.length,
        server_time: Math.floor(now / 1000),
        ...reply,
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
