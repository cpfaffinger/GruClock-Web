// SPDX-License-Identifier: GPL-3.0-or-later
// Small helpers shared by the routes.

import type { Database } from "./db";

/** Static files of the portal (public/) */
export interface Assets {
    fetch(request: Request): Promise<Response>;
}

export interface Env {
    DB: Database;
    ASSETS: Assets;
    RP_ID: string;
    ORIGIN: string;
    RP_NAME: string;
    CHECKIN_INTERVAL_S: string;
    LOG_INTERVAL_S: string;
    LOG_RETENTION_INFO_DAYS: string;
    LOG_RETENTION_WARN_DAYS: string;
    LOG_RETENTION_ERROR_DAYS: string;
    LOG_MAX_CHUNKS_PER_DEVICE: string;
    HISTORY_STEP_S: string;
    HISTORY_HOURS: string;
    MAX_DEVICES: string;
}

export class HttpError extends Error {
    constructor(
        public status: number,
        message: string,
    ) {
        super(message);
    }
}

const SECURITY_HEADERS: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
};

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json; charset=utf-8", ...SECURITY_HEADERS, ...headers },
    });
}

export function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
    return new Response(body, {
        status,
        headers: { "Content-Type": "text/plain; charset=utf-8", ...SECURITY_HEADERS, ...headers },
    });
}

export function intVar(value: string | undefined, fallback: number): number {
    const n = Number.parseInt(value ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function b64url(bytes: Uint8Array): string {
    let bin = "";
    for (const b of bytes) {
        bin += String.fromCharCode(b);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(value: string): Uint8Array<ArrayBuffer> {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
    const bin = atob(b64);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

export function randomBytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    crypto.getRandomValues(out);
    return out;
}

export function randomId(n = 24): string {
    return b64url(randomBytes(n));
}

// Human friendly token: groups of 4 characters from an alphabet without look-alikes
const TOKEN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function humanToken(groups: number): string {
    const bytes = randomBytes(groups * 4);
    const chars = Array.from(bytes, (b) => TOKEN_ALPHABET[b % TOKEN_ALPHABET.length]);
    const parts: string[] = [];
    for (let i = 0; i < groups; i++) {
        parts.push(chars.slice(i * 4, i * 4 + 4).join(""));
    }
    return parts.join("-");
}

export function normalizeToken(token: string): string {
    return token.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readJson<T>(request: Request, maxBytes: number): Promise<T> {
    const length = Number(request.headers.get("Content-Length") ?? "0");
    if (length > maxBytes) {
        throw new HttpError(413, "request too large");
    }
    const body = await request.text();
    if (body.length > maxBytes) {
        throw new HttpError(413, "request too large");
    }
    try {
        return JSON.parse(body) as T;
    } catch {
        throw new HttpError(400, "invalid JSON");
    }
}

export function clip(value: unknown, max: number): string {
    if (typeof value !== "string") {
        return "";
    }
    return value.length > max ? value.slice(0, max) : value;
}

export function optInt(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

export function getCookie(request: Request, name: string): string | null {
    const header = request.headers.get("Cookie");
    if (!header) {
        return null;
    }
    for (const part of header.split(";")) {
        const [k, ...v] = part.trim().split("=");
        if (k === name) {
            return v.join("=");
        }
    }
    return null;
}
