import { describe, expect, it } from "vitest";
import { appendHistory, chunkLevel, logLevel, scrubConfig, warnWindow } from "../src/device";
import { fromB64url, b64url, humanToken, normalizeToken } from "../src/util";

describe("scrubConfig", () => {
    it("masks keys that look like secrets, also nested", () => {
        const out = scrubConfig({
            ssid: "Home",
            wifi_password: "secret",
            api_token: "abc",
            nested: { psk: "x", ok: 1 },
            list: [{ key: "k", name: "n" }],
        });
        expect(out).toEqual({
            ssid: "Home",
            wifi_password: "***",
            api_token: "***",
            nested: { psk: "***", ok: 1 },
            list: [{ key: "***", name: "n" }],
        });
    });

    it("limits depth and string length", () => {
        let deep: Record<string, unknown> = { v: "x".repeat(1000) };
        for (let i = 0; i < 10; i++) {
            deep = { d: deep };
        }
        const text = JSON.stringify(scrubConfig(deep));
        expect(text.length).toBeLessThan(400);
    });
});

describe("logLevel", () => {
    it("reads the level of a GruClock log line", () => {
        expect(logLevel("[09:20:24](WARN)::SecureStorage: NVS magic not found")).toBe("WARN");
        expect(logLevel("[09:20:24](INFO)::Global: x")).toBe("INFO");
        expect(logLevel("free text")).toBe("");
    });
});

describe("tokens", () => {
    it("normalizes user input", () => {
        expect(normalizeToken(" abcd-efgh 2345 ")).toBe("ABCDEFGH2345");
    });
    it("creates grouped tokens without look-alike characters", () => {
        const t = humanToken(4);
        expect(t).toMatch(/^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/);
    });
    it("round-trips base64url", () => {
        const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
        expect(Array.from(fromB64url(b64url(bytes)))).toEqual(Array.from(bytes));
    });
});

describe("chunkLevel", () => {
    it("takes the highest level of the lines", () => {
        expect(chunkLevel(["INFO", "", "WARN", "INFO"])).toBe("WARN");
        expect(chunkLevel(["INFO", "ERROR", "WARN"])).toBe("ERROR");
        expect(chunkLevel(["", ""])).toBe("");
    });
});

describe("appendHistory", () => {
    it("adds at most one point per step and keeps only the window", () => {
        const first = appendHistory("[]", [1000, 15000, -60, 10], 840, 3600);
        expect(JSON.parse(first ?? "")).toEqual([[1000, 15000, -60, 10]]);
        expect(appendHistory(first, [1500, 15000, -60, 500], 840, 3600)).toBeNull();
        const second = appendHistory(first, [1900, 14000, -61, 900], 840, 3600);
        expect(JSON.parse(second ?? "")).toHaveLength(2);
        const later = appendHistory(second, [5000, 13000, -62, 4000], 840, 3600);
        expect(JSON.parse(later ?? "")).toEqual([[1900, 14000, -61, 900], [5000, 13000, -62, 4000]]);
    });
    it("survives broken stored data", () => {
        expect(JSON.parse(appendHistory("not json", [10, 1, 2, 3], 840, 3600) ?? "")).toEqual([[10, 1, 2, 3]]);
    });
});

describe("warnWindow", () => {
    const day = 24 * 3600 * 1000;
    it("counts warnings within 24 h of the first one and starts a new window after that", () => {
        expect(warnWindow(0, 0, 0, day * 10)).toEqual([0, 0]);
        expect(warnWindow(0, 0, 2, day * 10)).toEqual([day * 10, 2]);
        expect(warnWindow(day * 10, 2, 1, day * 10 + 1000)).toEqual([day * 10, 3]);
        expect(warnWindow(day * 10, 3, 1, day * 11 + 1)).toEqual([day * 11 + 1, 1]);
    });
});
