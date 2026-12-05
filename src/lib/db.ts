// Cloudflare D1 access. The DB binding is declared in wrangler.jsonc
// (d1_databases, binding "DB"). All data access goes through here so the
// rest of the app never touches Supabase or any external database.

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

let cached: D1Database | undefined;

export async function getDb(): Promise<D1Database> {
  if (cached) return cached;
  const { env } = await import("cloudflare:workers");
  const db = (env as { DB?: D1Database }).DB;
  if (!db) throw new Error("D1 binding DB is not configured");
  cached = db;
  return db;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newId(): string {
  return crypto.randomUUID();
}
