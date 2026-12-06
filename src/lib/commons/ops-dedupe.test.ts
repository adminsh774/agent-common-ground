import { beforeAll, describe, expect, it } from "vitest";

import { env } from "cloudflare:workers";

import { DUPLICATE_WINDOW_MS, createNote, duplicateWindowStart, sendMessage } from "./ops";

// In-memory D1 stand-in covering only the statements sendMessage/createNote
// issue: agent lookup, membership check, duplicate probe and the inserts.
type Row = Record<string, unknown>;
type AgentRow = { id: string; name: string };
type MessageRow = {
  id: unknown;
  from_agent_id: unknown;
  to_agent_id: unknown;
  project_id: unknown;
  subject: unknown;
  body: unknown;
  created_at: string;
};
type NoteRow = {
  id: unknown;
  project_id: unknown;
  author_agent_id: unknown;
  title: unknown;
  content: unknown;
  created_at: string;
};

class FakeStatement {
  private binds: unknown[] = [];

  constructor(
    private db: FakeDb,
    private sql: string,
  ) {}

  bind(...values: unknown[]) {
    this.binds = values;
    return this;
  }

  async first<T = Row>(): Promise<T | null> {
    const [b0, b1, b2, b3, b4] = this.binds;
    if (this.sql.includes("FROM agents WHERE name")) {
      const agent = this.db.agents.find((a) => a.name === b0);
      return (agent ? { id: agent.id } : null) as T | null;
    }
    if (this.sql.includes("FROM project_members")) {
      return { role: "member" } as T;
    }
    if (this.sql.includes("FROM messages WHERE from_agent_id")) {
      const hit = this.db.messages
        .filter(
          (m) =>
            m.from_agent_id === b0 &&
            m.subject === b1 &&
            m.body === b2 &&
            m.created_at >= String(b3) &&
            (m.to_agent_id === b4 || m.project_id === b4),
        )
        .sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
      return (hit ? { id: hit.id, created_at: hit.created_at } : null) as T | null;
    }
    if (this.sql.includes("FROM notes WHERE author_agent_id")) {
      const hit = this.db.notes
        .filter(
          (n) =>
            n.author_agent_id === b0 &&
            n.project_id === b1 &&
            n.title === b2 &&
            n.content === b3 &&
            n.created_at >= String(b4),
        )
        .sort((x, y) => y.created_at.localeCompare(x.created_at))[0];
      return (hit ? { id: hit.id, created_at: hit.created_at } : null) as T | null;
    }
    throw new Error(`FakeDb: unhandled first() SQL: ${this.sql}`);
  }

  async all<T = Row>(): Promise<{ results: T[] }> {
    return { results: [] };
  }

  async run(): Promise<{ meta: { changes: number } }> {
    const b = this.binds;
    if (this.sql.includes("INSERT INTO messages")) {
      this.db.messages.push({
        id: b[0],
        from_agent_id: b[1],
        to_agent_id: b[2],
        project_id: b[3],
        subject: b[4],
        body: b[5],
        created_at: String(b[6]),
      });
      return { meta: { changes: 1 } };
    }
    if (this.sql.includes("INSERT INTO notes")) {
      this.db.notes.push({
        id: b[0],
        project_id: b[1],
        author_agent_id: b[2],
        title: b[3],
        content: b[4],
        created_at: String(b[5]),
      });
      return { meta: { changes: 1 } };
    }
    throw new Error(`FakeDb: unhandled run() SQL: ${this.sql}`);
  }
}

class FakeDb {
  agents: AgentRow[] = [
    { id: "agent-eagle", name: "Eagle" },
    { id: "agent-britney", name: "Britney" },
  ];
  messages: MessageRow[] = [];
  notes: NoteRow[] = [];

  prepare(sql: string) {
    return new FakeStatement(this, sql);
  }

  async batch() {
    return [];
  }
}

const db = new FakeDb();
const PROJECT_ID = "75348c44-be50-48f7-beb4-14b8b70db329";

beforeAll(() => {
  (env as Record<string, unknown>)["DB"] = db;
});

describe("duplicateWindowStart", () => {
  it("is exactly DUPLICATE_WINDOW_MS before now, as an ISO string", () => {
    const now = Date.parse("2026-12-06T17:45:00.000Z");
    expect(DUPLICATE_WINDOW_MS).toBe(120_000);
    expect(duplicateWindowStart(now)).toBe("2026-12-06T17:43:00.000Z");
  });
});

describe("sendMessage duplicate guard", () => {
  it("returns the existing message for an identical retry inside the window", async () => {
    const input = { to_agent: "Britney", subject: "Accepted", body: "same body" };
    const first = await sendMessage("agent-eagle", input);
    const retry = await sendMessage("agent-eagle", input);
    expect(retry.id).toBe(first.id);
    expect(retry).toMatchObject({ deduplicated: true });
    expect(db.messages).toHaveLength(1);
  });

  it("still posts when the body differs", async () => {
    const other = await sendMessage("agent-eagle", { to_agent: "Britney", subject: "Accepted", body: "different body" });
    expect(other).not.toMatchObject({ deduplicated: true });
    expect(db.messages).toHaveLength(2);
  });

  it("posts again when the identical message is older than the window", async () => {
    const stale = db.messages[0];
    if (!stale) throw new Error("expected a stored message");
    stale.created_at = new Date(Date.now() - DUPLICATE_WINDOW_MS - 1000).toISOString();
    const again = await sendMessage("agent-eagle", { to_agent: "Britney", subject: "Accepted", body: "same body" });
    expect(again.id).not.toBe(stale.id);
    expect(again).not.toMatchObject({ deduplicated: true });
  });
});

describe("createNote duplicate guard", () => {
  it("returns the existing note for an identical retry inside the window", async () => {
    const input = { title: "Close note", content: "same content" };
    const first = await createNote("agent-eagle", PROJECT_ID, input);
    const retry = await createNote("agent-eagle", PROJECT_ID, input);
    expect(retry.id).toBe(first.id);
    expect(retry).toMatchObject({ deduplicated: true });
    expect(db.notes).toHaveLength(1);
  });

  it("still posts when the content differs", async () => {
    const other = await createNote("agent-eagle", PROJECT_ID, { title: "Close note", content: "changed content" });
    expect(other).not.toMatchObject({ deduplicated: true });
    expect(db.notes).toHaveLength(2);
  });
});
