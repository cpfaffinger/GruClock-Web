// SPDX-License-Identifier: GPL-3.0-or-later
// Node entry point: HTTP server in front of the portal's fetch-style handler (src/index.ts), the static files,
// the database migrations at start and the daily clean-up.
//
// Runs behind a reverse proxy (nginx) that terminates TLS and sets X-Forwarded-Proto and X-Real-IP.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { loadEnv } from "./config";
import { migrate, openDatabase } from "./db";
import { pruneData } from "./device";
import { handle, VERSION } from "./index";
import { staticAssets } from "./static";

const MAX_BODY_BYTES = 256 * 1024; // the routes allow 32 KB at most; this only stops abuse early
const PRUNE_HOUR = 3;
const PRUNE_MINUTE = 17;

const appDir = resolve(process.env.APP_DIR ?? process.cwd());
const port = Number.parseInt(process.env.PORT ?? "3000", 10);
const host = process.env.HOST ?? "0.0.0.0";

function first(value: string | string[] | undefined): string | undefined {
    return Array.isArray(value) ? value[0] : value?.split(",")[0]?.trim();
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (size > MAX_BODY_BYTES) {
            return null;
        }
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

async function toRequest(req: IncomingMessage): Promise<Request | number> {
    const proto = first(req.headers["x-forwarded-proto"]) === "https" ? "https" : "http";
    const hostHeader = first(req.headers.host) ?? "localhost";
    let url: URL;
    try {
        url = new URL(req.url ?? "/", `${proto}://${hostHeader}`);
    } catch {
        return 400;
    }
    const headers = new Headers();
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
        try {
            headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
        } catch {
            return 400;
        }
    }
    const method = req.method ?? "GET";
    let body: Buffer | null = null;
    if (method !== "GET" && method !== "HEAD") {
        body = await readBody(req);
        if (body === null) {
            return 413;
        }
    }
    return new Request(url, { method, headers, body: body ? new Uint8Array(body) : undefined });
}

async function send(res: ServerResponse, response: Response, head: boolean) {
    res.statusCode = response.status;
    for (const [key, value] of response.headers) {
        if (key !== "set-cookie") {
            res.setHeader(key, value);
        }
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) {
        res.setHeader("Set-Cookie", cookies);
    }
    if (head || response.body === null) {
        res.end();
        return;
    }
    res.end(Buffer.from(await response.arrayBuffer()));
}

/** runs fn every day at hh:mm local time (TZ) */
function daily(hour: number, minute: number, fn: () => Promise<void>) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(hour, minute, 0, 0);
    if (next <= now) {
        next.setDate(next.getDate() + 1);
    }
    setTimeout(() => {
        fn().catch((e: unknown) => console.error("daily job:", e));
        daily(hour, minute, fn);
    }, next.getTime() - now.getTime());
}

async function main() {
    const db = await openDatabase();
    const applied = await migrate(db, resolve(appDir, "migrations"));
    if (applied.length > 0) {
        console.log(`migrations applied: ${applied.join(", ")}`);
    }
    const env = loadEnv(db, staticAssets(resolve(appDir, "public")));

    const prune = async () => {
        const started = Date.now();
        await pruneData(env);
        console.log(`clean-up done in ${Date.now() - started} ms`);
    };
    daily(PRUNE_HOUR, PRUNE_MINUTE, prune);

    const server = createServer((req, res) => {
        toRequest(req)
            .then(async (request) => {
                if (typeof request === "number") {
                    res.statusCode = request;
                    res.end();
                    return;
                }
                await send(res, await handle(request, env), req.method === "HEAD");
            })
            .catch((e: unknown) => {
                console.error(e);
                if (!res.headersSent) {
                    res.statusCode = 500;
                }
                res.end();
            });
    });
    server.keepAliveTimeout = 65_000;
    server.listen(port, host, () => {
        console.log(`gruclock-web ${VERSION} on ${host}:${port}, origin ${env.ORIGIN}`);
    });

    const stop = (signal: string) => {
        console.log(`${signal}: shutting down`);
        server.close(() => {
            db.close().finally(() => process.exit(0));
        });
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on("SIGTERM", () => stop("SIGTERM"));
    process.on("SIGINT", () => stop("SIGINT"));
}

main().catch((e: unknown) => {
    console.error(e);
    process.exit(1);
});
