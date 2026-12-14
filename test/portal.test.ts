// Integration tests: the whole request handler against PostgreSQL (PGlite, in memory).
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { newApiKey } from "../src/auth";
import { loadEnv } from "../src/config";
import { Database, migrate, pgliteDriver, translate } from "../src/db";
import { configMac, pruneData } from "../src/device";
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
    expect(await migrate(db, resolve(__dirname, "../migrations"))).toEqual(["0001_init.sql", "0002_remote_config.sql", "0003_locate.sql"]);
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
        expect(body).toMatchObject({ ok: true, interval_s: 60, log_interval_s: 15, ack_seq: 2, accepted: 2 });
        expect(body.send_config).toBeUndefined(); // the config came with this check-in
        expect(body.config_key).toBeUndefined(); // old firmware: no remote configuration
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
        expect(stats.totals).toMatchObject({ devices: 1, online: 1, warnings_24h: 2, expected_checkins_per_day: 1440 });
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

describe("remote configuration", () => {
    const ID = "gc-bbbbbb";
    const CONFIG = { tz_name: "Europe/Vienna", pages: 7, countdown_title: "Neue Lage" };
    let cfgKey = "";

    const put = (path: string, body: unknown, key = writeKey) =>
        api(path, key, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    async function report(remote: Record<string, unknown>, extra: Record<string, unknown> = {}, id = ID) {
        await db.prepare("UPDATE devices SET last_seen = last_seen - 60000 WHERE id = ?").bind(id).run();
        const res = await checkin({ id, key: KEY, boot_id: "c1", ...STATE, remote_config: { v: 1, ...remote }, ...extra });
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, any>;
    }
    const row = (id = ID) => db.prepare("SELECT * FROM devices WHERE id = ?").bind(id).first<Record<string, any>>();

    it("refuses clocks whose firmware cannot be configured remotely", async () => {
        expect((await put("/api/admin/devices/gc-179f08/config", { pages: 3 })).status).toBe(409);
    });

    it("hands a new clock its signing key once it asks without one", async () => {
        const body = await report({ key: false, rev: 0 }, { config: CONFIG });
        expect(body.config_key).toMatch(/^[0-9a-f]{32}$/);
        expect(body.config_set).toBeUndefined();
        expect(body.send_config).toBeUndefined();
        cfgKey = body.config_key;
        expect((await row())?.config_key).toBe(cfgKey);
        const again = await report({ key: true, rev: 0 });
        expect(again.config_key).toBeUndefined();
    });

    it("validates changes and needs a write key", async () => {
        expect((await put(`/api/admin/devices/${ID}/config`, { pages: 3 }, readKey)).status).toBe(403);
        for (const bad of [{ wifi_password: "x" }, { pages: 0 }, { colors: [{ mode: 0, color: "#fff" }] }, {},
            { countdown_target: "2026-02-30T10:00" }, { countdown_title: "ä".repeat(13) }, { timezone: "CET 1" }]) {
            expect((await put(`/api/admin/devices/${ID}/config`, bad)).status, JSON.stringify(bad)).toBe(400);
        }
        expect((await put("/api/admin/devices/gc-404040/config", { pages: 3 })).status).toBe(404);
    });

    it("merges queued changes and sends them signed with the next check-in", async () => {
        expect(await (await put(`/api/admin/devices/${ID}/config`, { countdown_title: "Neu", pages: 5 })).json())
            .toEqual({ ok: true, rev: 1 });
        expect(await (await put(`/api/admin/devices/${ID}/config`, { pages: 3 })).json()).toEqual({ ok: true, rev: 2 });
        const { devices } = (await (await api("/api/admin/devices")).json()) as { devices: Record<string, unknown>[] };
        expect(devices.find((d) => d.id === ID)).toMatchObject({ config_pending_set: true, remote_config: true });

        const body = await report({ key: true, rev: 0 });
        expect(body.config_set.rev).toBe(2);
        expect(JSON.parse(body.config_set.data)).toEqual({ countdown_title: "Neu", pages: 3 });
        expect(body.config_set.mac).toBe(configMac(cfgKey, ID, 2, body.config_set.data));
        expect(body.config_set.mac).not.toBe(configMac(cfgKey, "gc-cccccc", 2, body.config_set.data));
    });

    it("takes the clock's result over and stops sending the change", async () => {
        const body = await report({ key: true, rev: 2, result: "ok", result_rev: 2 }, { config: { ...CONFIG, pages: 3 } });
        expect(body.config_set).toBeUndefined();
        expect(await row()).toMatchObject({ config_pending: null, config_result: "ok", config_device_rev: 2 });
        const detail = (await (await api(`/api/admin/devices/${ID}`)).json()) as { device: Record<string, any> };
        expect(detail.device).toMatchObject({ config_pending: null, config_key_set: true, config_rev: 2 });
        expect(detail.device.config.pages).toBe(3);
        expect(detail.device.config_key).toBeUndefined();
    });

    it("keeps a change the clock refused and shows why", async () => {
        await put(`/api/admin/devices/${ID}/config`, { clock_blink_colon: true });
        const body = await report({ key: true, rev: 2, result: "error: signature invalid (rev 3)", result_rev: 3 });
        expect(body.config_set.rev).toBe(3);
        expect(await row()).toMatchObject({ config_result: "error: signature invalid (rev 3)" });
        expect(JSON.parse(String((await row())?.config_pending))).toEqual({ clock_blink_colon: true });
        // an invalid value is handled by the clock (rev counts as done) and reported as an error
        const done = await report({ key: true, rev: 3, result: "error: pages: at least one page", result_rev: 3 });
        expect(done.config_set).toBeUndefined();
        expect(await row()).toMatchObject({ config_pending: null, config_result: "error: pages: at least one page" });
    });

    it("withdraws a queued change", async () => {
        await put(`/api/admin/devices/${ID}/config`, { clock_seconds_bar: false });
        expect((await api(`/api/admin/devices/${ID}/config`, writeKey, { method: "DELETE" })).status).toBe(200);
        expect((await report({ key: true, rev: 3 })).config_set).toBeUndefined();
        // the revision keeps counting, a withdrawn one is never reused
        expect(await (await put(`/api/admin/devices/${ID}/config`, { clock_seconds_bar: false })).json())
            .toEqual({ ok: true, rev: 5 });
        await api(`/api/admin/devices/${ID}/config`, writeKey, { method: "DELETE" });
    });

    it("asks the clock for its configuration when wanted", async () => {
        expect((await api(`/api/admin/devices/${ID}/config/refresh`, writeKey, { method: "POST" })).status).toBe(200);
        expect((await report({ key: true, rev: 3 })).send_config).toBe(true);
        expect((await report({ key: true, rev: 3 }, { config: CONFIG })).send_config).toBeUndefined();
        expect((await report({ key: true, rev: 3 })).send_config).toBeUndefined();
        expect((await row())?.config_wanted).toBe(false);
    });

    it("re-creates a deleted clock: asks for its config, continues its revisions, issues a key", async () => {
        await api(`/api/admin/devices/${ID}`, writeKey, { method: "DELETE" });
        const body = await checkin({ id: ID, key: KEY, boot_id: "c1", ...STATE, remote_config: { v: 1, key: true, rev: 7 } });
        const res = (await body.json()) as Record<string, unknown>;
        expect(res.send_config).toBe(true);
        expect(res.config_key).toBeUndefined(); // the clock keeps its key; the portal has none until re-keyed
        expect(await (await put(`/api/admin/devices/${ID}/config`, { pages: 1 })).json()).toEqual({ ok: true, rev: 8 });
        // without the key the change cannot be signed and is not sent; a clock without key gets a new one
        expect((await report({ key: true, rev: 7 })).config_set).toBeUndefined();
        const rekey = await report({ key: false, rev: 7 });
        expect(rekey.config_set.mac).toBe(configMac(rekey.config_key, ID, 8, rekey.config_set.data));
    });

    it("queues one change for the whole fleet", async () => {
        const all = (await (await put("/api/admin/config", { devices: "all", settings: { clock_blink_colon: true } })).json()) as Record<string, any>;
        expect(all.queued.map((q: { id: string }) => q.id)).toEqual([ID]);
        const some = (await (await put("/api/admin/config", { devices: [ID, "gc-179f08"], settings: { pages: 7 } })).json()) as Record<string, any>;
        expect(some.ok).toBe(false);
        expect(some.failed[0].id).toBe("gc-179f08");
        expect((await put("/api/admin/config", { devices: "some", settings: { pages: 7 } })).status).toBe(400);
    });
});

describe("locate", () => {
    const ID = "gc-dddddd";
    const post = (body: unknown, id = ID, key = writeKey) =>
        api(`/api/admin/devices/${id}/locate`, key, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
    async function report(locate_s: number | undefined) {
        await db.prepare("UPDATE devices SET last_seen = last_seen - 60000 WHERE id = ?").bind(ID).run();
        const res = await checkin({ id: ID, key: KEY, boot_id: "d1", ...STATE, config: {}, locate_s });
        expect(res.status).toBe(200);
        return (await res.json()) as Record<string, any>;
    }

    it("refuses clocks whose firmware cannot locate", async () => {
        expect((await post({ seconds: 60 }, "gc-179f08")).status).toBe(409);
        expect((await post({ seconds: 60 }, "gc-404040")).status).toBe(404);
    });

    it("tells a capable clock nothing to do until asked", async () => {
        const body = await report(0);
        expect(body.locate_s).toBe(0);
        expect(body.interval_s).toBe(60);
    });

    it("validates and needs a write key", async () => {
        expect((await post({ seconds: 60 }, ID, readKey)).status).toBe(403);
        expect((await post({ seconds: 3601 })).status).toBe(400);
        expect((await post({ seconds: -1 })).status).toBe(400);
        expect((await post({ seconds: "5" })).status).toBe(400);
    });

    it("locates with the next check-in and polls faster while located", async () => {
        expect((await post({})).status).toBe(200); // default 300 s
        const body = await report(0);
        expect(body.locate_s).toBeGreaterThan(290);
        expect(body.locate_s).toBeLessThanOrEqual(300);
        expect(body.interval_s).toBe(10);
        await report(297);
        const detail = (await (await api(`/api/admin/devices/${ID}`)).json()) as { device: Record<string, any> };
        expect(detail.device.locate_s).toBe(297);
        expect(detail.device.locate_until).toBeGreaterThan(Date.now());
        const { devices } = (await (await api("/api/admin/devices")).json()) as { devices: Record<string, any>[] };
        expect(devices.find((d) => d.id === ID)?.locate_s).toBe(297);
    });

    it("lists devices with a thinned-out history", async () => {
        const { devices } = (await (await api("/api/admin/devices")).json()) as { devices: Record<string, any>[] };
        const d = devices.find((x) => x.id === ID)!;
        expect(Array.isArray(d.history)).toBe(true);
        expect(d.history.length).toBeGreaterThan(0);
        const [at, heap, rssi, uptime] = d.history[d.history.length - 1];
        expect(at).toBeGreaterThan(1e12); // milliseconds
        expect([typeof heap, typeof rssi, typeof uptime]).toEqual(["number", "number", "number"]);
    });

    it("switches off again", async () => {
        expect((await post({ seconds: 0 })).status).toBe(200);
        const body = await report(280);
        expect(body.locate_s).toBe(0);
        expect(body.interval_s).toBe(10); // the clock still shows it until it got this answer
        expect((await report(0)).interval_s).toBe(60);
        // old firmware without locate_s gets no locate field
        await db.prepare("UPDATE devices SET last_seen = last_seen - 60000 WHERE id = 'gc-179f08'").run();
        const old = (await (await checkin({ id: "gc-179f08", key: KEY, boot_id: "a1", ...STATE })).json()) as Record<string, unknown>;
        expect(old.locate_s).toBeUndefined();
    });

    it("checks in faster while located on the clock itself", async () => {
        const body = await report(120);
        expect(body.locate_s).toBe(0);
        expect(body.interval_s).toBe(10);
        expect((await report(0)).interval_s).toBe(60);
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
