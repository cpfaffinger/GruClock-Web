// SPDX-License-Identifier: GPL-3.0-or-later
// Database access on PostgreSQL with the small part of the Cloudflare D1 API the routes use
// (prepare / bind / first / all / run / batch), so the route code stayed as it was when the portal ran on D1.
//
// Placeholders are written D1 style: "?" (next number) or "?N" (numbered). They become PostgreSQL's "$N" with a
// cast from the JavaScript type of the value (integer -> bigint, other number -> float8, string -> text,
// boolean -> boolean), so PostgreSQL never has to guess a parameter type. NULL stays uncast and takes the type
// of its context (e.g. the target column).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Param = string | number | boolean | null;

export interface QueryResult {
    rows: Record<string, unknown>[];
    rowCount: number;
}

export type QueryFn = (sql: string, params: Param[]) => Promise<QueryResult>;

/** What the shim needs from a PostgreSQL client: node-postgres in production, PGlite for tests and local runs. */
export interface Driver {
    query: QueryFn;
    /** runs fn in one transaction (all or nothing, like a D1 batch) */
    transaction<T>(fn: (query: QueryFn) => Promise<T>): Promise<T>;
    /** runs a script with several statements and no parameters (migrations) */
    script(sql: string): Promise<void>;
    close(): Promise<void>;
}

export interface RunResult<T = Record<string, unknown>> {
    results: T[];
    meta: { changes: number };
}

/** D1 placeholders -> PostgreSQL placeholders with casts (see top of file). Quoted text is left alone. */
export function translate(sql: string, params: readonly Param[]): string {
    const cast = (n: number): string => {
        const v = params[n - 1];
        if (typeof v === "number") {
            return Number.isInteger(v) ? "::bigint" : "::float8";
        }
        if (typeof v === "string") {
            return "::text";
        }
        if (typeof v === "boolean") {
            return "::boolean";
        }
        return "";
    };
    let out = "";
    let next = 0; // SQLite rule: a bare "?" is the highest number used so far + 1
    let i = 0;
    while (i < sql.length) {
        const c = sql[i];
        if (c === "'" || c === '"') {
            const end = sql.indexOf(c, i + 1);
            const stop = end < 0 ? sql.length : end + 1;
            out += sql.slice(i, stop);
            i = stop;
            continue;
        }
        if (c !== "?") {
            out += c;
            i++;
            continue;
        }
        let j = i + 1;
        while (j < sql.length && sql[j] >= "0" && sql[j] <= "9") {
            j++;
        }
        const n = j > i + 1 ? Number(sql.slice(i + 1, j)) : next + 1;
        if (n < 1 || n > params.length) {
            throw new Error(`SQL parameter ?${n} has no value (${params.length} bound)`);
        }
        next = Math.max(next, n);
        out += `$${n}${cast(n)}`;
        i = j;
    }
    return out;
}

export class Statement {
    constructor(
        private readonly db: Database,
        readonly sql: string,
        readonly params: Param[] = [],
    ) {}

    bind(...params: (Param | undefined)[]): Statement {
        return new Statement(
            this.db,
            this.sql,
            params.map((p) => (p === undefined ? null : p)),
        );
    }

    async first<T = Record<string, unknown>>(): Promise<T | null> {
        const r = await this.db.execute(this);
        return (r.rows[0] as T | undefined) ?? null;
    }

    async all<T = Record<string, unknown>>(): Promise<RunResult<T>> {
        const r = await this.db.execute(this);
        return { results: r.rows as T[], meta: { changes: r.rowCount } };
    }

    async run(): Promise<RunResult> {
        const r = await this.db.execute(this);
        return { results: r.rows, meta: { changes: r.rowCount } };
    }
}

export class Database {
    constructor(readonly driver: Driver) {}

    prepare(sql: string): Statement {
        return new Statement(this, sql);
    }

    execute(stmt: Statement, query: QueryFn = this.driver.query): Promise<QueryResult> {
        return query(translate(stmt.sql, stmt.params), stmt.params);
    }

    /** like D1: the statements run in order in one transaction */
    batch<T = Record<string, unknown>>(statements: Statement[]): Promise<RunResult<T>[]> {
        return this.driver.transaction(async (query) => {
            const out: RunResult<T>[] = [];
            for (const stmt of statements) {
                const r = await this.execute(stmt, query);
                out.push({ results: r.rows as T[], meta: { changes: r.rowCount } });
            }
            return out;
        });
    }

    close(): Promise<void> {
        return this.driver.close();
    }
}

// ---------- drivers ----------

const INT8 = 20;
const NUMERIC = 1700;

/** node-postgres pool (production: DATABASE_URL) */
export async function pgDriver(connectionString: string): Promise<Driver> {
    const pg = (await import("pg")).default;
    // COUNT(*), SUM() and the unix-ms columns are bigint / numeric: return them as numbers like D1 did
    pg.types.setTypeParser(INT8, (v: string) => Number(v));
    pg.types.setTypeParser(NUMERIC, (v: string) => Number(v));
    const pool = new pg.Pool({ connectionString, max: 5, idleTimeoutMillis: 30_000 });
    pool.on("error", (e: Error) => console.error("database pool:", e.message));
    const map = (r: { rows: Record<string, unknown>[]; rowCount: number | null }): QueryResult => ({
        rows: r.rows,
        rowCount: r.rowCount ?? 0,
    });
    return {
        query: async (sql, params) => map(await pool.query(sql, params)),
        transaction: async (fn) => {
            const client = await pool.connect();
            try {
                await client.query("BEGIN");
                const result = await fn(async (sql, params) => map(await client.query(sql, params)));
                await client.query("COMMIT");
                return result;
            } catch (e) {
                await client.query("ROLLBACK").catch(() => undefined);
                throw e;
            } finally {
                client.release();
            }
        },
        script: async (sql) => {
            await pool.query(sql);
        },
        close: () => pool.end(),
    };
}

/** PGlite: PostgreSQL in WebAssembly, in memory or in a folder (tests, local runs without a database server) */
export async function pgliteDriver(dataDir?: string): Promise<Driver> {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite(dataDir);
    // bigint / numeric come back as strings (PGlite ignores custom parsers for numeric): numbers, like node-postgres
    const map = (r: {
        rows: unknown[];
        fields: { name: string; dataTypeID: number }[];
        affectedRows?: number;
    }): QueryResult => {
        const numeric = r.fields.filter((f) => f.dataTypeID === INT8 || f.dataTypeID === NUMERIC).map((f) => f.name);
        const rows = r.rows as Record<string, unknown>[];
        for (const row of rows) {
            for (const name of numeric) {
                const v = row[name];
                if (typeof v === "string" || typeof v === "bigint") {
                    row[name] = Number(v);
                }
            }
        }
        return { rows, rowCount: r.affectedRows ?? rows.length };
    };
    return {
        query: async (sql, params) => map(await db.query(sql, params)),
        transaction: (fn) => db.transaction((tx) => fn(async (sql, params) => map(await tx.query(sql, params)))),
        script: async (sql) => {
            await db.exec(sql);
        },
        close: () => db.close(),
    };
}

/** DATABASE_URL set: PostgreSQL server. Not set: PGlite in PGLITE_DIR (or in memory). */
export async function openDatabase(env: Record<string, string | undefined> = process.env): Promise<Database> {
    const driver = env.DATABASE_URL ? await pgDriver(env.DATABASE_URL) : await pgliteDriver(env.PGLITE_DIR || undefined);
    return new Database(driver);
}

// ---------- migrations ----------

const MIGRATION_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Applies migrations/NNNN_name.sql in order, each once and in its own transaction. Returns the names applied. */
export async function migrate(db: Database, dir: string): Promise<string[]> {
    await db.driver.script(
        "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)",
    );
    const done = new Set(
        (await db.prepare("SELECT name FROM schema_migrations").all<{ name: string }>()).results.map((r) => r.name),
    );
    const applied: string[] = [];
    for (const name of readdirSync(dir).filter((f) => MIGRATION_RE.test(f)).sort()) {
        if (done.has(name)) {
            continue;
        }
        const sql = readFileSync(join(dir, name), "utf8");
        await db.driver.script(
            `BEGIN;\n${sql}\n;INSERT INTO schema_migrations (name, applied_at) VALUES ('${name}', ${Date.now()});\nCOMMIT;`,
        );
        applied.push(name);
    }
    return applied;
}
