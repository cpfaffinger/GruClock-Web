#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Create an API key directly in D1 (for the operator; in the portal: Zugang -> API-Schlüssel).
// Only the SHA-256 hash is stored; the key is printed once.
//
//   npm run key:create -- "Analyse-Skript"            -> read-only key
//   npm run key:create -- "Admin-Skript" --write      -> read + write key
//   add --local for the local development database

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const name = args.find((a) => !a.startsWith("--"));
if (!name || name.length > 64 || /['\\]/.test(name)) {
    console.error('usage: npm run key:create -- "<name>" [--write] [--local]   (name: 1-64 characters, no quotes)');
    process.exit(2);
}
const scope = args.includes("--write") ? "write" : "read";
const target = args.includes("--local") ? "--local" : "--remote";

const key = `gck_${randomBytes(32).toString("base64url")}`;
const hash = createHash("sha256").update(key).digest("hex");
const id = randomBytes(12).toString("base64url");
const sql =
    "INSERT INTO api_keys (id, name, hash, prefix, scope, created_at) VALUES " +
    `('${id}', '${name}', '${hash}', '${key.slice(0, 10)}', '${scope}', ${Date.now()});`;

const dir = mkdtempSync(join(tmpdir(), "gruclock-"));
const file = join(dir, "api-key.sql");
writeFileSync(file, sql);
try {
    execFileSync("npx", ["wrangler", "d1", "execute", "gruclock", target, "--yes", `--file=${file}`], {
        stdio: ["ignore", "ignore", "inherit"],
        shell: process.platform === "win32",
    });
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log(`\nAPI key "${name}" (${scope === "write" ? "read + write" : "read-only"}), shown once:\n`);
console.log(`    ${key}\n`);
console.log("Use it as: Authorization: Bearer <key>   (API description: /api/openapi.json)");
