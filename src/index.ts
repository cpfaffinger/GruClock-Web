// SPDX-License-Identifier: GPL-3.0-or-later
// GruClock-Web: open call-home portal for GruClock devices.

import * as admin from "./admin";
import * as auth from "./auth";
import { handleCheckin } from "./device";
import { openApiSpec } from "./openapi";
import { Env, HttpError, json } from "./util";

export const VERSION = "2.2.0";
const DEVICE_PATHS = ["/api/v1/device/checkin", "/api/v1/info"];

type Handler = (request: Request, env: Env, param: string) => Promise<Response>;

interface Route {
    method: string;
    pattern: RegExp;
    handler: Handler;
    csrf: boolean;
}

const routes: Route[] = [];
function route(method: string, path: string, handler: Handler, csrf = true) {
    const pattern = new RegExp(`^${path.replace(":id", "([A-Za-z0-9_-]{1,128})")}$`);
    routes.push({ method, pattern, handler, csrf });
}

// open device API (no login, no CSRF: called by the clocks)
route("POST", "/api/v1/device/checkin", (r, e) => handleCheckin(r, e), false);
route("GET", "/api/v1/info", async () => json({ service: "gruclock-web", version: VERSION }), false);
route("GET", "/api/openapi.json", async (_r, e) => json(openApiSpec(e.ORIGIN, VERSION)), false);

// auth
route("GET", "/api/auth/status", (r, e) => auth.status(r, e));
route("POST", "/api/auth/register/options", (r, e) => auth.registerOptions(r, e));
route("POST", "/api/auth/register/verify", (r, e) => auth.registerVerify(r, e));
route("POST", "/api/auth/login/options", (r, e) => auth.loginOptions(r, e));
route("POST", "/api/auth/login/verify", (r, e) => auth.loginVerify(r, e));
route("POST", "/api/auth/logout", (r, e) => auth.logout(r, e));
route("POST", "/api/auth/handover", (r, e) => auth.createHandover(r, e));
route("GET", "/api/auth/passkeys", (r, e) => auth.listPasskeys(r, e));
route("PATCH", "/api/auth/passkeys/:id", (r, e, id) => auth.updatePasskey(r, e, id));
route("DELETE", "/api/auth/passkeys/:id", (r, e, id) => auth.deletePasskey(r, e, id));
route("GET", "/api/auth/apikeys", (r, e) => auth.listApiKeys(r, e));
route("POST", "/api/auth/apikeys", (r, e) => auth.createApiKey(r, e));
route("DELETE", "/api/auth/apikeys/:id", (r, e, id) => auth.deleteApiKey(r, e, id));

// portal
route("GET", "/api/admin/devices", (r, e) => admin.listDevices(r, e));
route("GET", "/api/admin/devices/:id", (r, e, id) => admin.getDevice(r, e, id));
route("PATCH", "/api/admin/devices/:id", (r, e, id) => admin.updateDevice(r, e, id));
route("DELETE", "/api/admin/devices/:id", (r, e, id) => admin.deleteDevice(r, e, id));
route("PUT", "/api/admin/devices/:id/config", (r, e, id) => admin.setDeviceConfig(r, e, id));
route("DELETE", "/api/admin/devices/:id/config", (r, e, id) => admin.cancelDeviceConfig(r, e, id));
route("POST", "/api/admin/devices/:id/config/refresh", (r, e, id) => admin.requestDeviceConfig(r, e, id));
route("PUT", "/api/admin/config", (r, e) => admin.setFleetConfig(r, e));
route("POST", "/api/admin/devices/:id/locate", (r, e, id) => admin.locateDevice(r, e, id));
route("GET", "/api/admin/devices/:id/logs", (r, e, id) => admin.deviceLogs(r, e, id));
route("GET", "/api/admin/devices/:id/logs.txt", (r, e, id) => admin.deviceLogsText(r, e, id));
route("GET", "/api/admin/logs", (r, e) => admin.searchLogs(r, e));
route("GET", "/api/admin/stats", (r, e) => admin.fleetStats(r, e));

/** Browser requests that change state must come from the portal itself (the session cookie is SameSite=Strict too). */
function checkCsrf(request: Request, env: Env) {
    if (request.method === "GET" || request.method === "HEAD") {
        return;
    }
    // API-key requests carry no cookie authority (see requireAccess); browsers cannot add this header cross-site
    if (request.headers.has("Authorization")) {
        return;
    }
    const origin = request.headers.get("Origin");
    if (request.headers.get("X-GruClock") !== "1" || (origin !== null && origin !== env.ORIGIN)) {
        throw new HttpError(403, "cross-site request refused");
    }
}

export async function handle(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // The clocks report over plain HTTP (an ESP8266 has no room for TLS next to an OTA image). Everything
    // else (portal, passkeys, session cookie) is HTTPS only, as soon as the portal's ORIGIN is https.
    if (url.protocol === "http:" && env.ORIGIN.startsWith("https:") && !DEVICE_PATHS.includes(url.pathname)) {
        url.protocol = "https:";
        return Response.redirect(url.toString(), 301);
    }
    try {
        for (const r of routes) {
            const m = r.pattern.exec(url.pathname);
            if (!m) {
                continue;
            }
            if (r.method !== request.method) {
                continue;
            }
            if (r.csrf) {
                checkCsrf(request, env);
            }
            return await r.handler(request, env, m[1] ?? "");
        }
        if (url.pathname.startsWith("/api/")) {
            return json({ ok: false, error: "not found" }, 404);
        }
        return env.ASSETS.fetch(request);
    } catch (e) {
        if (e instanceof HttpError) {
            return json({ ok: false, error: e.message }, e.status);
        }
        console.error(e);
        return json({ ok: false, error: "internal error" }, 500);
    }
}
