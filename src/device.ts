// SPDX-License-Identifier: GPL-3.0-or-later
// Open device endpoint: clocks report their state, their configuration (without secrets) and new log lines.

import { clip, Env, HttpError, intVar, json, optInt, readJson, sha256Hex } from "./util";

const MAX_BODY = 32 * 1024;
const MAX_LINES = 100;
const MAX_LINE_LEN = 300;
const MAX_CONFIG_LEN = 8 * 1024;
const MIN_SECONDS_BETWEEN_CHECKINS = 5;

const ID_RE = /^gc-[0-9a-f]{6,12}$/;
const KEY_RE = /^[0-9a-f]{32,64}$/;
const BOOT_RE = /^[0-9a-f]{1,16}$/;
const SECRET_KEY_RE = /pass|token|secret|key|psk/i;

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
    const existing = await env.DB.prepare("SELECT key_hash, last_seen, boot_id FROM devices WHERE id = ?")
        .bind(id)
        .first<{ key_hash: string; last_seen: number; boot_id: string }>();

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

    const interval = intVar(env.CHECKIN_INTERVAL_S, 300);
    const publicIp = request.headers.get("CF-Connecting-IP") ?? "";
    const newBoot = !existing || existing.boot_id !== bootId;

    const statements: D1PreparedStatement[] = [];
    statements.push(
        env.DB.prepare(
            `INSERT INTO devices (id, key_hash, mac, model, fw, ip, public_ip, ssid, rssi, uptime_s, free_heap, max_block,
                                  reset_reason, time_valid, boot_id, interval_s, config, first_seen, last_seen, boot_seen, checkins)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18, ?18, 1)
             ON CONFLICT (id) DO UPDATE SET
                mac = ?3, model = ?4, fw = ?5, ip = ?6, public_ip = ?7, ssid = ?8, rssi = ?9, uptime_s = ?10,
                free_heap = ?11, max_block = ?12, reset_reason = ?13, time_valid = ?14, boot_id = ?15,
                interval_s = ?16, config = CASE WHEN ?19 THEN ?17 ELSE config END, last_seen = ?18,
                boot_seen = CASE WHEN ?20 THEN ?18 ELSE boot_seen END, checkins = checkins + 1`,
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
            newBoot ? 1 : 0,
        ),
    );

    statements.push(
        env.DB.prepare(
            "INSERT INTO checkins (device_id, at, uptime_s, free_heap, rssi, ip) VALUES (?, ?, ?, ?, ?, ?)",
        ).bind(id, now, optInt(body.uptime_s), optInt(body.free_heap), optInt(body.rssi), clip(body.ip, 64)),
    );

    let accepted = 0;
    let ackSeq: number | null = null;
    const firstSeq = optInt(body.log_seq);
    if (Array.isArray(body.logs) && firstSeq !== null && firstSeq >= 0) {
        const lines = body.logs.slice(0, MAX_LINES);
        const insert = env.DB.prepare(
            "INSERT OR IGNORE INTO logs (device_id, boot_id, seq, received_at, level, line) VALUES (?, ?, ?, ?, ?, ?)",
        );
        lines.forEach((raw, i) => {
            const line = clip(raw, MAX_LINE_LEN);
            if (line.length > 0) {
                statements.push(insert.bind(id, bootId, firstSeq + i, now, logLevel(line), line));
                accepted++;
            }
        });
        ackSeq = firstSeq + lines.length;
    }

    await env.DB.batch(statements);

    return json({
        ok: true,
        interval_s: interval,
        log_interval_s: intVar(env.LOG_INTERVAL_S, 60),
        ack_seq: ackSeq,
        accepted,
        server_time: Math.floor(now / 1000),
    });
}

/** Daily clean-up (cron trigger) */
export async function pruneData(env: Env): Promise<void> {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const logCutoff = now - intVar(env.LOG_RETENTION_DAYS, 30) * day;
    const checkinCutoff = now - intVar(env.CHECKIN_RETENTION_DAYS, 30) * day;
    const maxLines = intVar(env.LOG_MAX_LINES_PER_DEVICE, 5000);

    await env.DB.batch([
        env.DB.prepare("DELETE FROM logs WHERE received_at < ?").bind(logCutoff),
        env.DB.prepare("DELETE FROM checkins WHERE at < ?").bind(checkinCutoff),
        env.DB.prepare("DELETE FROM challenges WHERE expires_at < ?").bind(now),
        env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
        env.DB.prepare("DELETE FROM enroll_tokens WHERE expires_at IS NOT NULL AND expires_at < ?").bind(now - day),
        env.DB.prepare(
            `DELETE FROM logs WHERE id IN (
                SELECT id FROM (
                    SELECT id, ROW_NUMBER() OVER (PARTITION BY device_id ORDER BY id DESC) AS rn FROM logs
                ) WHERE rn > ?)`,
        ).bind(maxLines),
    ]);
}
