import { describe, expect, it } from "vitest";
import { logLevel, scrubConfig } from "../src/device";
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
