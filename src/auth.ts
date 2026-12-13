// SPDX-License-Identifier: GPL-3.0-or-later
// Passkey-only login for a single portal user with any number of passkeys.
// New passkeys are enrolled with a one-time token: the initial token of the deployment, or a short-lived
// hand-over token created while logged in (e.g. to onboard a phone that has no passkey yet).

import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
    type AuthenticationResponseJSON,
    type AuthenticatorTransport,
    type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import qrcode from "qrcode-generator";
import {
    b64url,
    clip,
    Env,
    fromB64url,
    getCookie,
    HttpError,
    humanToken,
    json,
    normalizeToken,
    randomBytes,
    randomId,
    readJson,
    sha256Hex,
} from "./util";

const SESSION_COOKIE = "gc_session";
const SESSION_DAYS = 30;
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const HANDOVER_TTL_MS = 15 * 60 * 1000;
const MAX_BODY = 16 * 1024;

export interface Session {
    hash: string;
    credentialId: string | null;
}

interface CredentialRow {
    id: string;
    public_key: string;
    counter: number;
    transports: string;
    name: string;
    created_at: number;
    last_used: number | null;
}

export async function tokenHash(token: string): Promise<string> {
    return sha256Hex(`gruclock-enroll:${normalizeToken(token)}`);
}

export async function getSession(request: Request, env: Env): Promise<Session | null> {
    const raw = getCookie(request, SESSION_COOKIE);
    if (!raw || raw.length > 128) {
        return null;
    }
    const hash = await sha256Hex(raw);
    const row = await env.DB.prepare("SELECT credential_id FROM sessions WHERE hash = ? AND expires_at > ?")
        .bind(hash, Date.now())
        .first<{ credential_id: string | null }>();
    return row ? { hash, credentialId: row.credential_id } : null;
}

/** Passkey session only: passkeys, API keys and hand-over codes can never be managed with an API key. */
export async function requireSession(request: Request, env: Env): Promise<Session> {
    if (request.headers.has("Authorization")) {
        throw new HttpError(403, "only possible when logged in with a passkey, not with an API key");
    }
    const session = await getSession(request, env);
    if (!session) {
        throw new HttpError(401, "Anmeldung erforderlich");
    }
    return session;
}

export type Scope = "read" | "write";
const API_KEY_RE = /^gck_[A-Za-z0-9_-]{32,64}$/;

/**
 * Data API access: a passkey session (full access) or an API key ("Authorization: Bearer gck_..."),
 * read-only or read + write. A request that carries an API key is never authorised by a cookie.
 */
export async function requireAccess(request: Request, env: Env, need: Scope): Promise<void> {
    const header = request.headers.get("Authorization");
    if (header === null) {
        await requireSession(request, env);
        return;
    }
    const key = header.replace(/^Bearer\s+/i, "").trim();
    if (!API_KEY_RE.test(key)) {
        throw new HttpError(401, "invalid API key");
    }
    const row = await env.DB.prepare("SELECT id, scope FROM api_keys WHERE hash = ?")
        .bind(await sha256Hex(key))
        .first<{ id: string; scope: Scope }>();
    if (!row) {
        throw new HttpError(401, "invalid API key");
    }
    if (need === "write" && row.scope !== "write") {
        throw new HttpError(403, "this API key is read-only");
    }
    await env.DB.prepare("UPDATE api_keys SET last_used = ? WHERE id = ?").bind(Date.now(), row.id).run();
}

export function newApiKey(): string {
    return `gck_${randomId(32)}`;
}

export async function listApiKeys(request: Request, env: Env): Promise<Response> {
    await requireSession(request, env);
    const rows = await env.DB.prepare(
        "SELECT id, name, prefix, scope, created_at, last_used FROM api_keys ORDER BY created_at",
    ).all();
    return json({ keys: rows.results });
}

export async function createApiKey(request: Request, env: Env): Promise<Response> {
    await requireSession(request, env);
    const body = await readJson<{ name?: unknown; scope?: unknown }>(request, MAX_BODY);
    const name = clip(body.name, 64).trim();
    const scope: Scope = body.scope === "write" ? "write" : "read";
    if (!name) {
        throw new HttpError(400, "Name fehlt");
    }
    const key = newApiKey();
    const id = randomId(12);
    await env.DB.prepare(
        "INSERT INTO api_keys (id, name, hash, prefix, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
        .bind(id, name, await sha256Hex(key), key.slice(0, 10), scope, Date.now())
        .run();
    // the key is shown exactly once
    return json({ id, name, scope, key });
}

export async function deleteApiKey(request: Request, env: Env, id: string): Promise<Response> {
    await requireSession(request, env);
    await env.DB.prepare("DELETE FROM api_keys WHERE id = ?").bind(id).run();
    return json({ ok: true });
}

async function createSession(env: Env, credentialId: string): Promise<string> {
    const raw = randomId(32);
    const now = Date.now();
    await env.DB.prepare("INSERT INTO sessions (hash, credential_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
        .bind(await sha256Hex(raw), credentialId, now, now + SESSION_DAYS * 86400 * 1000)
        .run();
    return `${SESSION_COOKIE}=${raw}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`;
}

async function userId(env: Env): Promise<Uint8Array<ArrayBuffer>> {
    const row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'user_id'").first<{ value: string }>();
    if (row) {
        return fromB64url(row.value);
    }
    const id = b64url(randomBytes(16));
    await env.DB.prepare("INSERT INTO meta (key, value) VALUES ('user_id', ?) ON CONFLICT (key) DO NOTHING").bind(id).run();
    const again = await env.DB.prepare("SELECT value FROM meta WHERE key = 'user_id'").first<{ value: string }>();
    return fromB64url(again?.value ?? id);
}

async function validEnrollToken(env: Env, hash: string): Promise<boolean> {
    const row = await env.DB.prepare(
        "SELECT 1 AS ok FROM enroll_tokens WHERE hash = ? AND used_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
    )
        .bind(hash, Date.now())
        .first();
    return row !== null;
}

async function storeChallenge(env: Env, challenge: string, purpose: string, tokenHashValue: string | null) {
    const id = randomId(16);
    await env.DB.prepare(
        "INSERT INTO challenges (id, challenge, purpose, token_hash, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
        .bind(id, challenge, purpose, tokenHashValue, Date.now() + CHALLENGE_TTL_MS)
        .run();
    return id;
}

async function takeChallenge(env: Env, id: unknown, purpose: string) {
    if (typeof id !== "string" || id.length > 64) {
        throw new HttpError(400, "invalid challenge");
    }
    const row = await env.DB.prepare(
        "DELETE FROM challenges WHERE id = ? AND purpose = ? AND expires_at > ? RETURNING challenge, token_hash",
    )
        .bind(id, purpose, Date.now())
        .first<{ challenge: string; token_hash: string | null }>();
    if (!row) {
        throw new HttpError(400, "Zeit abgelaufen, bitte noch einmal versuchen");
    }
    return row;
}

export async function status(request: Request, env: Env): Promise<Response> {
    const session = await getSession(request, env);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials").first<{ n: number }>();
    return json({ loggedIn: session !== null, passkeys: count?.n ?? 0, rpName: env.RP_NAME });
}

export async function registerOptions(request: Request, env: Env): Promise<Response> {
    const body = await readJson<{ token?: unknown }>(request, MAX_BODY);
    const session = await getSession(request, env);

    let tokenHashValue: string | null = null;
    if (!session) {
        if (typeof body.token !== "string" || normalizeToken(body.token).length < 12) {
            throw new HttpError(401, "Code fehlt");
        }
        tokenHashValue = await tokenHash(body.token);
        if (!(await validEnrollToken(env, tokenHashValue))) {
            throw new HttpError(403, "Code ungültig, schon benutzt oder abgelaufen");
        }
    }

    const existing = await env.DB.prepare("SELECT id, transports FROM credentials").all<{
        id: string;
        transports: string;
    }>();
    const options = await generateRegistrationOptions({
        rpName: env.RP_NAME,
        rpID: env.RP_ID,
        userName: "admin",
        userDisplayName: "GruClock Admin",
        userID: await userId(env),
        attestationType: "none",
        excludeCredentials: existing.results.map((c) => ({
            id: c.id,
            transports: JSON.parse(c.transports) as AuthenticatorTransport[],
        })),
        authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const challengeId = await storeChallenge(env, options.challenge, "register", tokenHashValue);
    return json({ challengeId, options });
}

export async function registerVerify(request: Request, env: Env): Promise<Response> {
    const body = await readJson<{ challengeId?: unknown; response?: RegistrationResponseJSON; name?: unknown }>(
        request,
        MAX_BODY,
    );
    const challenge = await takeChallenge(env, body.challengeId, "register");
    const session = await getSession(request, env);
    if (!challenge.token_hash && !session) {
        throw new HttpError(401, "Anmeldung erforderlich");
    }
    if (!body.response) {
        throw new HttpError(400, "missing response");
    }

    let verification;
    try {
        verification = await verifyRegistrationResponse({
            response: body.response,
            expectedChallenge: challenge.challenge,
            expectedOrigin: env.ORIGIN,
            expectedRPID: env.RP_ID,
            requireUserVerification: false,
        });
    } catch (e) {
        throw new HttpError(400, `Passkey konnte nicht geprüft werden: ${(e as Error).message}`);
    }
    if (!verification.verified || !verification.registrationInfo) {
        throw new HttpError(400, "Passkey konnte nicht geprüft werden");
    }

    if (challenge.token_hash) {
        // consume the one-time token atomically
        const used = await env.DB.prepare(
            "UPDATE enroll_tokens SET used_at = ? WHERE hash = ? AND used_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
        )
            .bind(Date.now(), challenge.token_hash, Date.now())
            .run();
        if (used.meta.changes !== 1) {
            throw new HttpError(403, "Code ungültig, schon benutzt oder abgelaufen");
        }
    }

    const cred = verification.registrationInfo.credential;
    const name = clip(body.name, 64).trim() || "Passkey";
    await env.DB.prepare(
        "INSERT INTO credentials (id, public_key, counter, transports, name, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
        .bind(cred.id, b64url(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? []), name, Date.now())
        .run();

    const headers: Record<string, string> = {};
    if (!session) {
        headers["Set-Cookie"] = await createSession(env, cred.id);
    }
    return json({ ok: true }, 200, headers);
}

export async function loginOptions(_request: Request, env: Env): Promise<Response> {
    const options = await generateAuthenticationOptions({ rpID: env.RP_ID, userVerification: "preferred" });
    const challengeId = await storeChallenge(env, options.challenge, "login", null);
    return json({ challengeId, options });
}

export async function loginVerify(request: Request, env: Env): Promise<Response> {
    const body = await readJson<{ challengeId?: unknown; response?: AuthenticationResponseJSON }>(request, MAX_BODY);
    const challenge = await takeChallenge(env, body.challengeId, "login");
    const response = body.response;
    if (!response || typeof response.id !== "string") {
        throw new HttpError(400, "missing response");
    }
    const cred = await env.DB.prepare("SELECT * FROM credentials WHERE id = ?").bind(response.id).first<CredentialRow>();
    if (!cred) {
        throw new HttpError(403, "Unbekannter Passkey");
    }

    let verification;
    try {
        verification = await verifyAuthenticationResponse({
            response,
            expectedChallenge: challenge.challenge,
            expectedOrigin: env.ORIGIN,
            expectedRPID: env.RP_ID,
            requireUserVerification: false,
            credential: {
                id: cred.id,
                publicKey: fromB64url(cred.public_key),
                counter: cred.counter,
                transports: JSON.parse(cred.transports) as AuthenticatorTransport[],
            },
        });
    } catch (e) {
        throw new HttpError(403, `Anmeldung fehlgeschlagen: ${(e as Error).message}`);
    }
    if (!verification.verified) {
        throw new HttpError(403, "Anmeldung fehlgeschlagen");
    }

    await env.DB.prepare("UPDATE credentials SET counter = ?, last_used = ? WHERE id = ?")
        .bind(verification.authenticationInfo.newCounter, Date.now(), cred.id)
        .run();
    return json({ ok: true }, 200, { "Set-Cookie": await createSession(env, cred.id) });
}

export async function logout(request: Request, env: Env): Promise<Response> {
    const session = await getSession(request, env);
    if (session) {
        await env.DB.prepare("DELETE FROM sessions WHERE hash = ?").bind(session.hash).run();
    }
    return json({ ok: true }, 200, {
        "Set-Cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`,
    });
}

export async function createHandover(request: Request, env: Env): Promise<Response> {
    await requireSession(request, env);
    const token = humanToken(4);
    const now = Date.now();
    const expiresAt = now + HANDOVER_TTL_MS;
    await env.DB.prepare("INSERT INTO enroll_tokens (hash, kind, created_at, expires_at) VALUES (?, 'handover', ?, ?)")
        .bind(await tokenHash(token), now, expiresAt)
        .run();
    const url = `${env.ORIGIN}/#enroll=${token}`;
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    return json({ token, url, expires_at: expiresAt, qr_svg: qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true }) });
}

export async function listPasskeys(request: Request, env: Env): Promise<Response> {
    const session = await requireSession(request, env);
    const rows = await env.DB.prepare(
        "SELECT id, name, created_at, last_used, transports FROM credentials ORDER BY created_at",
    ).all<CredentialRow>();
    return json({
        passkeys: rows.results.map((r) => ({
            id: r.id,
            name: r.name,
            created_at: r.created_at,
            last_used: r.last_used,
            transports: JSON.parse(r.transports) as string[],
            current: r.id === session.credentialId,
        })),
    });
}

export async function updatePasskey(request: Request, env: Env, id: string): Promise<Response> {
    await requireSession(request, env);
    const body = await readJson<{ name?: unknown }>(request, MAX_BODY);
    const name = clip(body.name, 64).trim();
    if (!name) {
        throw new HttpError(400, "name required");
    }
    await env.DB.prepare("UPDATE credentials SET name = ? WHERE id = ?").bind(name, id).run();
    return json({ ok: true });
}

export async function deletePasskey(request: Request, env: Env, id: string): Promise<Response> {
    await requireSession(request, env);
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM credentials").first<{ n: number }>();
    if ((count?.n ?? 0) <= 1) {
        throw new HttpError(409, "Der letzte Passkey kann nicht gelöscht werden");
    }
    await env.DB.batch([
        env.DB.prepare("DELETE FROM credentials WHERE id = ?").bind(id),
        env.DB.prepare("DELETE FROM sessions WHERE credential_id = ?").bind(id),
    ]);
    return json({ ok: true });
}
