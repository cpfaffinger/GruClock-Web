// SPDX-License-Identifier: GPL-3.0-or-later
// Operator commands, run inside the app container (same database settings as the server):
//
//   docker compose exec app node dist/cli.js bootstrap-token        initial enrollment token (first passkey)
//   docker compose exec app node dist/cli.js api-key "Name"         read-only API key
//   docker compose exec app node dist/cli.js api-key "Name" --write read + write API key
//
// Only SHA-256 hashes are stored; the token or key is printed once.

import { resolve } from "node:path";
import { newApiKey, tokenHash } from "./auth";
import { migrate, openDatabase, type Database } from "./db";
import { humanToken, randomId, sha256Hex } from "./util";

const BOOTSTRAP_GROUPS = 6;

async function bootstrapToken(db: Database) {
    const token = humanToken(BOOTSTRAP_GROUPS);
    const now = Date.now();
    await db.batch([
        // earlier unused bootstrap tokens become invalid
        db.prepare("UPDATE enroll_tokens SET used_at = ? WHERE kind = 'bootstrap' AND used_at IS NULL").bind(now),
        db
            .prepare("INSERT INTO enroll_tokens (hash, kind, created_at, expires_at) VALUES (?, 'bootstrap', ?, NULL)")
            .bind(await tokenHash(token), now),
    ]);
    console.log("\nInitial enrollment token (valid once, until a passkey is registered with it):\n");
    console.log(`    ${token}\n`);
    console.log('Open the portal, choose "Passkey mit Code einrichten" and enter this token.');
}

async function apiKey(db: Database, name: string | undefined, write: boolean) {
    if (!name || name.trim().length === 0 || name.length > 64) {
        throw new Error('usage: api-key "<name>" [--write]   (name: 1-64 characters)');
    }
    const key = newApiKey();
    const scope = write ? "write" : "read";
    await db
        .prepare("INSERT INTO api_keys (id, name, hash, prefix, scope, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(randomId(12), name.trim(), await sha256Hex(key), key.slice(0, 10), scope, Date.now())
        .run();
    console.log(`\nAPI key "${name.trim()}" (${write ? "read + write" : "read-only"}), shown once:\n`);
    console.log(`    ${key}\n`);
    console.log("Use it as: Authorization: Bearer <key>   (API description: /api/openapi.json)");
}

async function main() {
    const [command, ...args] = process.argv.slice(2);
    const db = await openDatabase();
    try {
        await migrate(db, resolve(process.env.APP_DIR ?? process.cwd(), "migrations"));
        if (command === "bootstrap-token") {
            await bootstrapToken(db);
        } else if (command === "api-key") {
            await apiKey(
                db,
                args.find((a) => !a.startsWith("--")),
                args.includes("--write"),
            );
        } else {
            throw new Error("commands: bootstrap-token | api-key \"<name>\" [--write]");
        }
    } finally {
        await db.close();
    }
}

main().catch((e: unknown) => {
    console.error((e as Error).message);
    process.exit(2);
});
