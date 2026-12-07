import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import { tursoDb } from "./db";

function memoryDb() {
  const client = createClient({ url: ":memory:" });
  return tursoDb({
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
}

describe("tursoDb adapter", () => {
  it("runs prepare/bind/first/all/run like D1", async () => {
    const db = memoryDb();
    await db
      .prepare("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, flag INTEGER)")
      .run();
    const ins = await db
      .prepare("INSERT INTO t (id, n, flag) VALUES (?, ?, ?)")
      .bind("a", 3, true)
      .run();
    expect(ins.meta.changes).toBe(1);
    await db.prepare("INSERT INTO t (id, n, flag) VALUES (?, ?, ?)").bind("b", 4, false).run();

    const one = await db
      .prepare("SELECT id, n, flag FROM t WHERE id = ?")
      .bind("a")
      .first<{ id: string; n: number; flag: number }>();
    expect(one).toMatchObject({ id: "a", n: 3, flag: 1 });

    const none = await db
      .prepare("SELECT id FROM t WHERE id = ?")
      .bind("missing")
      .first();
    expect(none).toBeNull();

    const all = await db.prepare("SELECT id FROM t ORDER BY id").all<{ id: string }>();
    expect(all.results.map((r) => r.id)).toEqual(["a", "b"]);
  });

  it("batch writes atomically and rejects foreign statements", async () => {
    const db = memoryDb();
    await db.prepare("CREATE TABLE t (id TEXT PRIMARY KEY)").run();
    await db.batch([
      db.prepare("INSERT INTO t (id) VALUES (?)").bind("x"),
      db.prepare("INSERT INTO t (id) VALUES (?)").bind("y"),
    ]);
    const all = await db.prepare("SELECT id FROM t ORDER BY id").all<{ id: string }>();
    expect(all.results.map((r) => r.id)).toEqual(["x", "y"]);

    const foreign = {
      bind: () => foreign,
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({ meta: { changes: 0 } }),
    };
    await expect(db.batch([foreign])).rejects.toThrow(/another backend/);
  });
});
