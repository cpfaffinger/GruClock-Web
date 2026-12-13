// Integration tests: the whole request handler against PostgreSQL (PGlite, in memory).
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newApiKey } from "../src/auth";
import { loadEnv } from "../src/config";
import { Database, migrate, pgliteDriver, translate } from "../src/db";
import { pruneData } from "../src/device";
import { handle } from "../src/index";
import { staticAssets } from "../src/static";
import { sha256Hex, type Env } from "../src/util";

const ORIGIN = "https://gruclock.test";
let db: Database;
let env: Env;
let readKey: string;
let writeKey: string;

const KEY = "0123456789abcdef0123456789abcdef";
// what the firmware sends on every check-in
const STATE = { fw: "gruclock-v1.1.0", rssi: -55, free_heap: 15000, uptime_s: 100, time_valid: true };

function checkin(body: Record<string, unknown>, ip = "203.0.113.7") {
    return handle(
        new Request("http://gruclock.test/api/v1/device/checkin", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Real-IP": ip },
            body: JSON.stringify(body),
        }),
        env,
    );
}

function api(path: string, key = readKey, init: RequestInit = {}) {
    return handle(
        new Request(`${ORIGIN}${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${key}`, ...(init.headers ?? {}) },
        }),
        env,
    );
}

async function addKey(scope: "read" | "write") {
    const key = newApiKey();
    await db
        .prepare("INSERT INTO api_keys (id, name, hash, prefix, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(`k-${scope}`, scope, await sha256Hex(key), key.slice(0, 10), scope, Date.now())
        .run();
    return key;
}

beforeAll(async () => {
    db = new Database(await pgliteDriver());
    expect(await migrate(db, resolve(__dirname, "../migrations"))).toEqual(["0001_init.sql"]);
    expect(await migrate(db, resolve(__dirname, "../migrations"))).toEqual([]);
    env = loadEnv(db, staticAssets(resolve(__dirname, "../public")), {
        ORIGIN,
        RP_ID: "gruclock.test",
    });
    readKey = await addKey("read");
    writeKey = await addKey("write");
}, 60_000);

afterAll(async () => {
    await db?.close();
});

describe("translate", () => {
    it("numbers placeholders like SQLite and casts by value type", () => {
        expect(translate("SELECT ? , ?, ?5", ["a", 1, null, 2.5, true])).toBe("SELECT $1::text , $2::bigint, $5::boolean");
        expect(translate("x = ?2 AND y = ? AND z = ?1", [1, "b", 3])).toBe(
            "x = $2::text AND y = $3::bigint AND z = $1::bigint",
        );
        expect(translate("a = ?", [null])).toBe("a = $1");
        expect(translate("a = ?", [1.5])).toBe("a = $1::float8");
    });
    it("leaves quoted text alone and refuses missing values", () => {
        expect(translate("a LIKE ? ESCAPE '\\' AND b = '?'", ["x"])).toBe("a LIKE $1::text ESCAPE '\\' AND b = '?'");
        expect(() => translate("a = ? AND b = ?", [1])).toThrow();
    });
});

describe("device check-in", () => {
    it("registers a new clock and stores its log lines", async () => {
        const res = await checkin({
            id: "gc-179f08",
            key: KEY,
            boot_id: "a1",
            ...STATE,
            config: { ssid: "Home", wifi_password: "secret" },
            log_seq: 0,
            logs: ["[10:00:00](INFO)::Boot: ok", "[10:00:01](WARN)::Net: Reset reason Exception"],
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as Record<string, unknown>;
        expect(body).toMatchObject({ ok: true, interval_s: 900, log_interval_s: 60, ack_seq: 2, accepted: 2 });
    });

    it("refuses another key for a known id and rate limits", async () => {
        const wrongKey = await checkin({ id: "gc-179f08", key: "f".repeat(32), boot_id: "a1" });
        expect(wrongKey.status).toBe(403);
        const tooSoon = await checkin({ id: "gc-179f08", key: KEY, boot_id: "a1" });
        expect(tooSoon.status).toBe(429);
    });

    it("skips re-sent lines and keeps the config when none is sent", async () => {
        await db.prepare("UPDATE devices SET last_seen = last_seen - 60000 WHERE id = 'gc-179f08'").run();
        const res = await checkin({
            id: "gc-179f08",
            key: KEY,
            boot_id: "a1",
            ...STATE,
            log_seq: 1,
            logs: ["[10:00:01](WARN)::Net: Reset reason Exception", "[10:15:00](ERROR)::Disk: full"],
        });
        expect(((await res.json()) as { accepted: number }).accepted).toBe(1);
        const row = await db
            .prepare("SELECT checkins, log_next, config, public_ip, warn_window_count FROM devices WHERE id = ?")
            .bind("gc-179f08")
            .first<Record<string, unknown>>();
        expect(row).toMatchObject({ checkins: 2, log_next: 3, public_ip: "203.0.113.7", warn_window_count: 2 });
        expect(JSON.parse(String(row?.config))).toEqual({ ssid: "Home", wifi_password: "***" });
    });

    it("rejects invalid ids", async () => {
        expect((await checkin({ id: "evil", key: KEY, boot_id: "a1" })).status).toBe(400);
    });
});

describe("portal API", () => {
    it("lists devices with numbers, not strings", async () => {
        const res = await api("/api/admin/devices");
        expect(res.status).toBe(200);
        const { devices } = (await res.json()) as { devices: Record<string, unknown>[] };
        expect(devices).toHaveLength(1);
        expect(devices[0]).toMatchObject({ id: "gc-179f08", rssi: -55, checkins: 2, warnings_24h: 2 });
        expect(typeof devices[0].last_seen).toBe("number");
    });

    it("shows a device with config and history", async () => {
        const res = await api("/api/admin/devices/gc-179f08");
        const body = (await res.json()) as { device: Record<string, unknown>; history: unknown[] };
        expect(body.device.fw).toBe("gruclock-v1.1.0");
        expect(body.history).toHaveLength(1);
        expect((await api("/api/admin/devices/gc-000000")).status).toBe(404);
    });

    it("pages and exports device logs", async () => {
        const logs = (await (await api("/api/admin/devices/gc-179f08/logs")).json()) as { logs: { seq: number }[] };
        expect(logs.logs.map((l) => l.seq)).toEqual([0, 1, 2]);
        const after = (await (await api("/api/admin/devices/gc-179f08/logs?after=1")).json()) as { logs: unknown[] };
        expect(after.logs).toHaveLength(1);
        const txt = await (await api("/api/admin/devices/gc-179f08/logs.txt")).text();
        expect(txt.trim().split("\n")).toHaveLength(3);
    });

    it("searches logs case-insensitively and by level", async () => {
        const search = async (qs: string) =>
            ((await (await api(`/api/admin/logs?${qs}`)).json()) as { logs: { line: string }[] }).logs;
        expect(await search("q=reset%20REASON")).toHaveLength(1);
        expect(await search("level=WARN")).toHaveLength(2);
        expect(await search("level=ERROR")).toHaveLength(1);
        expect(await search("q=100%25")).toHaveLength(0);
    });

    it("computes fleet stats", async () => {
        const stats = (await (await api("/api/admin/stats")).json()) as Record<string, any>;
        expect(stats.totals).toMatchObject({ devices: 1, online: 1, warnings_24h: 2, expected_checkins_per_day: 96 });
        expect(typeof stats.totals.avg_free_heap).toBe("number");
        expect(stats.firmware).toEqual([{ fw: "gruclock-v1.1.0", devices: 1 }]);
    });

    it("enforces the key scope and edits devices with a write key", async () => {
        const patch = { method: "PATCH", body: JSON.stringify({ name: "Küche" }) };
        expect((await api("/api/admin/devices/gc-179f08", readKey, patch)).status).toBe(403);
        expect((await api("/api/admin/devices/gc-179f08", writeKey, patch)).status).toBe(200);
        expect((await api("/api/admin/devices/gc-404040", writeKey, patch)).status).toBe(404);
        expect((await api("/api/admin/devices", "gck_wrong")).status).toBe(401);
        expect((await api("/api/auth/passkeys")).status).toBe(403);
    });

    it("deletes devices", async () => {
        await checkin({ id: "gc-aaaaaa", key: KEY, boot_id: "b", log_seq: 0, logs: ["x"] });
        expect((await api("/api/admin/devices/gc-aaaaaa", writeKey, { method: "DELETE" })).status).toBe(200);
        const left = await db.prepare("SELECT COUNT(*) AS n FROM log_chunks WHERE device_id = ?").bind("gc-aaaaaa").first();
        expect(left).toEqual({ n: 0 });
    });
});

describe("auth and routing", () => {
    it("reports the login status and creates the WebAuthn user once", async () => {
        const res = await handle(new Request(`${ORIGIN}/api/auth/status`), env);
        expect(await res.json()).toEqual({ loggedIn: false, passkeys: 0, rpName: "GruClock Fleet" });
        const options = await handle(
            new Request(`${ORIGIN}/api/auth/login/options`, {
                method: "POST",
                headers: { "X-GruClock": "1", Origin: ORIGIN },
            }),
            env,
        );
        expect(options.status).toBe(200);
    });

    it("refuses cross-site writes", async () => {
        const res = await handle(
            new Request(`${ORIGIN}/api/auth/logout`, { method: "POST", headers: { Origin: "https://evil.test" } }),
            env,
        );
        expect(res.status).toBe(403);
    });

    it("redirects the portal to HTTPS but keeps the device endpoints on HTTP", async () => {
        const page = await handle(new Request("http://gruclock.test/settings"), env);
        expect(page.status).toBe(301);
        expect(page.headers.get("Location")).toBe("https://gruclock.test/settings");
        const info = await handle(new Request("http://gruclock.test/api/v1/info"), env);
        expect(info.status).toBe(200);
    });

    it("serves the static pages with the _headers and falls back to index.html", async () => {
        const index = await handle(new Request(`${ORIGIN}/`), env);
        expect(index.headers.get("Content-Type")).toContain("text/html");
        expect(index.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
        expect((await handle(new Request(`${ORIGIN}/devices/gc-1`), env)).status).toBe(200);
        expect((await handle(new Request(`${ORIGIN}/missing.js`), env)).status).toBe(404);
        expect((await handle(new Request(`${ORIGIN}/_headers`), env)).status).toBe(404);
        expect((await handle(new Request(`${ORIGIN}/%2e%2e/package.json`), env)).status).toBe(404);
        expect((await handle(new Request(`${ORIGIN}/api/nothing`), env)).status).toBe(404);
    });
});

describe("clean-up", () => {
    it("deletes old INFO chunks first and keeps warnings longer", async () => {
        const day = 86400 * 1000;
        const now = Date.now();
        const insert = (level: string, ageDays: number) =>
            db
                .prepare(
                    "INSERT INTO log_chunks (device_id, boot_id, first_seq, n, received_at, level, lines) VALUES (?, 'z', 0, 1, ?, ?, 'x')",
                )
                .bind("gc-prune1", now - ageDays * day, level)
                .run();
        await insert("INFO", 8);
        await insert("WARN", 8);
        await insert("WARN", 31);
        await insert("ERROR", 31);
        await insert("ERROR", 91);
        await pruneData(env);
        const left = await db
            .prepare("SELECT level FROM log_chunks WHERE device_id = ? ORDER BY id")
            .bind("gc-prune1")
            .all<{ level: string }>();
        expect(left.results.map((r) => r.level)).toEqual(["WARN", "ERROR"]);
    });
});
