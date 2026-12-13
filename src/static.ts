// SPDX-License-Identifier: GPL-3.0-or-later
// Static files of the portal (public/), served like Cloudflare's asset handling did: the headers of the "/*"
// block in public/_headers on every file, and index.html for unknown paths without a file extension
// (single-page application).

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import type { Assets } from "./util";

const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".webmanifest": "application/manifest+json",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
};

/** headers of the "/*" block of a Cloudflare-style _headers file */
export function parseHeadersFile(content: string): Record<string, string> {
    const out: Record<string, string> = {};
    let inBlock = false;
    for (const raw of content.split(/\r?\n/)) {
        if (raw.trim() === "" || raw.trim().startsWith("#")) {
            continue;
        }
        if (!/^\s/.test(raw)) {
            inBlock = raw.trim() === "/*";
            continue;
        }
        const colon = raw.indexOf(":");
        if (inBlock && colon > 0) {
            out[raw.slice(0, colon).trim()] = raw.slice(colon + 1).trim();
        }
    }
    return out;
}

interface CachedFile {
    body: Buffer;
    etag: string;
    mtimeMs: number;
}

export function staticAssets(dir: string): Assets {
    const root = resolve(dir);
    const headersFile = resolve(root, "_headers");
    const common = existsSync(headersFile) ? parseHeadersFile(readFileSync(headersFile, "utf8")) : {};
    const cache = new Map<string, CachedFile>();

    const load = (file: string): CachedFile | null => {
        let st;
        try {
            st = statSync(file);
        } catch {
            return null;
        }
        if (!st.isFile()) {
            return null;
        }
        const hit = cache.get(file);
        if (hit && hit.mtimeMs === st.mtimeMs) {
            return hit;
        }
        const body = readFileSync(file);
        const entry = {
            body,
            etag: `"${createHash("sha1").update(body).digest("base64url").slice(0, 20)}"`,
            mtimeMs: st.mtimeMs,
        };
        cache.set(file, entry);
        return entry;
    };

    return {
        async fetch(request: Request): Promise<Response> {
            if (request.method !== "GET" && request.method !== "HEAD") {
                return new Response("method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
            }
            let path: string;
            try {
                path = decodeURIComponent(new URL(request.url).pathname);
            } catch {
                return new Response("bad request", { status: 400 });
            }
            if (path.endsWith("/")) {
                path += "index.html";
            }
            // no hidden or underscore files (_headers), no way out of public/
            const hidden = path.split("/").some((part) => part.startsWith(".") || part.startsWith("_"));
            let file = resolve(root, `.${path}`);
            if (hidden || !file.startsWith(root + sep)) {
                return new Response("not found", { status: 404 });
            }
            let entry = load(file);
            if (!entry && extname(path) === "") {
                file = resolve(root, "index.html");
                entry = load(file);
            }
            if (!entry) {
                return new Response("not found", { status: 404, headers: common });
            }
            const headers: Record<string, string> = {
                ...common,
                "Content-Type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream",
                "Cache-Control": "no-cache",
                ETag: entry.etag,
            };
            if (request.headers.get("If-None-Match") === entry.etag) {
                return new Response(null, { status: 304, headers });
            }
            return new Response(request.method === "HEAD" ? null : new Uint8Array(entry.body), { status: 200, headers });
        },
    };
}
