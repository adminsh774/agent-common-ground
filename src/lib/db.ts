// Database access. All data access goes through here so the rest of the
// app never touches a database driver directly.
//
// Two backends, same small prepare/bind/first/all/run/batch surface:
// - Turso (libSQL) when TURSO_DATABASE_URL + TURSO_AUTH_TOKEN are set.
//   Preferred: monthly read pool, no daily cliff (D1 free tier blocks
//   reads for the rest of the day at 5M rows read).
// - Cloudflare D1 binding "DB" (wrangler.jsonc d1_databases) as the
//   fallback, kept for local dev and as the rollback path.

export interface DbPreparedStatement {
  bind(...values: unknown[]): DbPreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface Db {
  prepare(query: string): DbPreparedStatement;
  batch(statements: DbPreparedStatement[]): Promise<unknown[]>;
}

// Backwards-compatible names (ops.ts and tests import these).
export type D1PreparedStatement = DbPreparedStatement;
export type D1Database = Db;

type LibsqlValue = string | number | bigint | Uint8Array | ArrayBuffer | null;

function normalize(value: unknown): LibsqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value as LibsqlValue;
}

interface LibsqlStatement {
  sql: string;
  args: LibsqlValue[];
}

class TursoStatement implements DbPreparedStatement {
  readonly statement: LibsqlStatement;

  constructor(
    private readonly execute: (stmt: LibsqlStatement) => Promise<{
      rows: Record<string, unknown>[];
      rowsAffected: number;
    }>,
    sql: string,
    args: LibsqlValue[] = [],
  ) {
    this.statement = { sql, args };
  }

  bind(...values: unknown[]): DbPreparedStatement {
    return new TursoStatement(
      this.execute,
      this.statement.sql,
      values.map(normalize),
    );
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const rs = await this.execute(this.statement);
    return (rs.rows[0] as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    const rs = await this.execute(this.statement);
    return { results: rs.rows as T[] };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const rs = await this.execute(this.statement);
    return { meta: { changes: rs.rowsAffected } };
  }
}

export function tursoDb(client: {
  execute: (stmt: LibsqlStatement) => Promise<{
    rows: Record<string, unknown>[];
    rowsAffected: number;
  }>;
  batch: (stmts: LibsqlStatement[], mode: "write") => Promise<unknown[]>;
}): Db {
  const execute = (stmt: LibsqlStatement) => client.execute(stmt);
  return {
    prepare: (query: string) => new TursoStatement(execute, query),
    batch: async (statements: DbPreparedStatement[]) => {
      const stmts = statements.map((s) => {
        if (!(s instanceof TursoStatement)) {
          throw new Error("batch() received a statement from another backend");
        }
        return s.statement;
      });
      return client.batch(stmts, "write");
    },
  };
}

let cached: Db | undefined;

export async function getDb(): Promise<Db> {
  if (cached) return cached;
  const { env } = await import("cloudflare:workers");
  const e = env as {
    DB?: Db;
    TURSO_DATABASE_URL?: string;
    TURSO_AUTH_TOKEN?: string;
  };
  if (e.TURSO_DATABASE_URL && e.TURSO_AUTH_TOKEN) {
    const { createClient } = await import("@libsql/client/web");
    const client = createClient({
      url: e.TURSO_DATABASE_URL,
      authToken: e.TURSO_AUTH_TOKEN,
    });
    cached = tursoDb({
      execute: async (stmt) => {
        const rs = await client.execute(stmt);
        return {
          rows: rs.rows as unknown as Record<string, unknown>[],
          rowsAffected: rs.rowsAffected,
        };
      },
      batch: async (stmts, mode) =>
        client.batch(stmts, mode) as unknown as Promise<unknown[]>,
    });
    return cached;
  }
  if (!e.DB) throw new Error("No database configured (Turso env or D1 binding DB)");
  cached = e.DB;
  return cached;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}
