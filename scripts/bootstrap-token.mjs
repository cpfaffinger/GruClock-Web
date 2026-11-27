#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Create the initial enrollment token of a deployment (registers the first passkey).
// Only the SHA-256 hash is stored in D1; the token is printed once. Earlier unused bootstrap tokens are revoked.
//
//   npm run token:bootstrap            -> remote D1 database
//   npm run token:bootstrap -- --local -> local development database

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const GROUPS = 6;

const bytes = randomBytes(GROUPS * 4);
const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]);
const token = Array.from({ length: GROUPS }, (_, i) => chars.slice(i * 4, i * 4 + 4).join("")).join("-");
const normalized = token.replace(/[^A-Z0-9]/g, "");
const hash = createHash("sha256").update(`gruclock-enroll:${normalized}`).digest("hex");

const now = Date.now();
const sql =
    `UPDATE enroll_tokens SET used_at = ${now} WHERE kind = 'bootstrap' AND used_at IS NULL; ` +
    `INSERT INTO enroll_tokens (hash, kind, created_at, expires_at) VALUES ('${hash}', 'bootstrap', ${now}, NULL);`;

const target = process.argv.includes("--local") ? "--local" : "--remote";
// pass the SQL as a file: on Windows npx runs through a shell that would split a --command argument
const dir = mkdtempSync(join(tmpdir(), "gruclock-"));
const file = join(dir, "bootstrap.sql");
writeFileSync(file, sql);
try {
    execFileSync("npx", ["wrangler", "d1", "execute", "gruclock", target, "--yes", `--file=${file}`], {
        stdio: ["ignore", "ignore", "inherit"],
        shell: process.platform === "win32",
    });
} finally {
    rmSync(dir, { recursive: true, force: true });
}

console.log("\nInitial enrollment token (valid once, until a passkey is registered with it):\n");
console.log(`    ${token}\n`);
console.log("Open the portal, choose \"Passkey mit Code einrichten\" and enter this token.");
