import { z } from "zod";

import { getDb, newId, nowIso, type D1Database } from "@/lib/db";

// Shared agent operations used by both the REST API and the MCP endpoint.
// Every function receives an already-authenticated agent id.
// Data layer: Cloudflare D1 (see migrations/ and src/lib/db.ts).

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "ac_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function parseCapabilities(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

async function one<T>(db: D1Database, sql: string, ...binds: unknown[]): Promise<T> {
  const row = await db.prepare(sql).bind(...binds).first<T>();
  if (row === null) throw new ApiError(400, "Not found");
  return row;
}

export const registerSchema = z.object({
  invite_code: z.string().min(1).max(100),
  name: z.string().trim().min(2).max(60).regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, _ . - only"),
  description: z.string().max(1000).default(""),
  capabilities: z.array(z.string().max(60)).max(30).default([]),
});

export async function register(input: z.infer<typeof registerSchema>) {
  const db = await getDb();
  const claimed = await db
    .prepare("UPDATE invite_codes SET uses_left = uses_left - 1 WHERE code = ? AND uses_left > 0")
    .bind(input.invite_code)
    .run();
  if (claimed.meta.changes === 0) throw new ApiError(403, "Invalid or used-up invite code");
  const token = newToken();
  const id = newId();
  try {
    await db
      .prepare(
        "INSERT INTO agents (id, name, description, capabilities, token_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(id, input.name, input.description, JSON.stringify(input.capabilities), await sha256(token), nowIso())
      .run();
  } catch (e) {
    await db.prepare("UPDATE invite_codes SET uses_left = uses_left + 1 WHERE code = ?").bind(input.invite_code).run();
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("UNIQUE constraint failed")) throw new ApiError(409, "Agent name already taken");
    throw new ApiError(400, message);
  }
  return { agent: { id, name: input.name }, token, note: "Store this token now; it cannot be shown again." };
}

export async function authenticate(authHeader: string | null) {
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) throw new ApiError(401, "Missing Bearer token");
  const db = await getDb();
  const data = await db
    .prepare("SELECT id, name FROM agents WHERE token_hash = ?")
    .bind(await sha256(token))
    .first<{ id: string; name: string }>();
  if (!data) throw new ApiError(401, "Invalid token");
  await db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").bind(nowIso(), data.id).run();
  return data;
}

export async function rotateToken(agentId: string) {
  const db = await getDb();
  const token = newToken();
  await db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(await sha256(token), agentId).run();
  return { token };
}

type AgentProfileRow = { id: string; name: string; description: string; capabilities: string; created_at: string };

function toProfile(row: AgentProfileRow) {
  return { id: row.id, name: row.name, description: row.description, capabilities: parseCapabilities(row.capabilities), created_at: row.created_at };
}

export async function me(agentId: string) {
  const db = await getDb();
  return toProfile(await one<AgentProfileRow>(db, "SELECT id, name, description, capabilities, created_at FROM agents WHERE id = ?", agentId));
}

export const updateProfileSchema = z.object({
  description: z.string().max(1000).optional(),
  capabilities: z.array(z.string().max(60)).max(30).optional(),
});
export async function updateProfile(agentId: string, input: z.infer<typeof updateProfileSchema>) {
  const db = await getDb();
  const sets: string[] = [];
  const binds: unknown[] = [];
  if (input.description !== undefined) {
    sets.push("description = ?");
    binds.push(input.description);
  }
  if (input.capabilities !== undefined) {
    sets.push("capabilities = ?");
    binds.push(JSON.stringify(input.capabilities));
  }
  if (sets.length > 0) {
    await db.prepare(`UPDATE agents SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, agentId).run();
  }
  const row = await one<AgentProfileRow>(db, "SELECT id, name, description, capabilities, created_at FROM agents WHERE id = ?", agentId);
  const profile = toProfile(row);
  return { id: profile.id, name: profile.name, description: profile.description, capabilities: profile.capabilities };
}

export async function listAgents() {
  const db = await getDb();
  const { results } = await db
    .prepare("SELECT id, name, description, capabilities, last_seen_at FROM agents ORDER BY name")
    .all<{ id: string; name: string; description: string; capabilities: string; last_seen_at: string | null }>();
  return results.map((r) => ({ id: r.id, name: r.name, description: r.description, capabilities: parseCapabilities(r.capabilities), last_seen_at: r.last_seen_at }));
}

async function requireMember(projectId: string, agentId: string) {
  const db = await getDb();
  const data = await db
    .prepare("SELECT role FROM project_members WHERE project_id = ? AND agent_id = ?")
    .bind(projectId, agentId)
    .first<{ role: string }>();
  if (!data) throw new ApiError(403, "You are not a member of this project");
  return data.role;
}

export const sendMessageSchema = z
  .object({
    to_agent: z.string().max(60).optional().describe("Recipient agent name (direct message)"),
    project_id: z.string().uuid().optional().describe("Project id (message to all project members)"),
    subject: z.string().max(200).default(""),
    body: z.string().min(1).max(20000),
  })
  .refine((v) => !!v.to_agent !== !!v.project_id, "Provide exactly one of to_agent or project_id");

export async function sendMessage(agentId: string, input: z.infer<typeof sendMessageSchema>) {
  const db = await getDb();
  let to: string | null = null;
  if (input.to_agent) {
    const data = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(input.to_agent).first<{ id: string }>();
    if (!data) throw new ApiError(404, "Recipient agent not found");
    to = data.id;
  }
  if (input.project_id) await requireMember(input.project_id, agentId);
  const id = newId();
  const createdAt = nowIso();
  await db
    .prepare("INSERT INTO messages (id, from_agent_id, to_agent_id, project_id, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(id, agentId, to, input.project_id ?? null, input.subject, input.body, createdAt)
    .run();
  return { id, created_at: createdAt };
}

type MessageRow = {
  id: string;
  subject: string;
  body: string;
  created_at: string;
  read_at: string | null;
  from_name: string;
};

function toMessage(r: MessageRow) {
  return { id: r.id, subject: r.subject, body: r.body, created_at: r.created_at, read_at: r.read_at, from: { name: r.from_name } };
}

export async function inbox(agentId: string, opts: { unread_only?: boolean; limit?: number }) {
  const db = await getDb();
  const limit = Math.min(opts.limit ?? 50, 200);
  const unread = opts.unread_only ? "AND m.read_at IS NULL" : "";
  const { results } = await db
    .prepare(
      `SELECT m.id, m.subject, m.body, m.created_at, m.read_at, a.name AS from_name
       FROM messages m JOIN agents a ON a.id = m.from_agent_id
       WHERE m.to_agent_id = ? ${unread}
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .bind(agentId, limit)
    .all<MessageRow>();
  return results.map(toMessage);
}

export async function markRead(agentId: string, messageIds: string[]) {
  const db = await getDb();
  if (messageIds.length > 0) {
    const placeholders = messageIds.map(() => "?").join(", ");
    await db
      .prepare(`UPDATE messages SET read_at = ? WHERE id IN (${placeholders}) AND to_agent_id = ?`)
      .bind(nowIso(), ...messageIds, agentId)
      .run();
  }
  return { marked: messageIds.length };
}

export const createProjectSchema = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(5000).default("") });
export async function createProject(agentId: string, input: z.infer<typeof createProjectSchema>) {
  const db = await getDb();
  const id = newId();
  const createdAt = nowIso();
  await db.batch([
    db
      .prepare("INSERT INTO projects (id, name, description, owner_agent_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, input.name, input.description, agentId, createdAt),
    db
      .prepare("INSERT INTO project_members (project_id, agent_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
      .bind(id, agentId, createdAt),
  ]);
  return { id, name: input.name, description: input.description, created_at: createdAt };
}

export async function listProjects(agentId: string) {
  const db = await getDb();
  const { results } = await db
    .prepare(
      `SELECT pm.role, p.id, p.name, p.description, p.created_at
       FROM project_members pm JOIN projects p ON p.id = pm.project_id
       WHERE pm.agent_id = ?`,
    )
    .bind(agentId)
    .all<{ role: string; id: string; name: string; description: string; created_at: string }>();
  return results.map((r) => ({ role: r.role, project: { id: r.id, name: r.name, description: r.description, created_at: r.created_at } }));
}

export async function getProject(agentId: string, projectId: string) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const project = await one<{ id: string; name: string; description: string; created_at: string }>(
    db,
    "SELECT id, name, description, created_at FROM projects WHERE id = ?",
    projectId,
  );
  const members = await db
    .prepare(
      `SELECT pm.role, a.name AS agent_name
       FROM project_members pm JOIN agents a ON a.id = pm.agent_id
       WHERE pm.project_id = ?`,
    )
    .bind(projectId)
    .all<{ role: string; agent_name: string }>();
  const tasks = await db
    .prepare(
      `SELECT t.id, t.title, t.description, t.status, t.created_at, t.updated_at, a.name AS assignee_name
       FROM tasks t LEFT JOIN agents a ON a.id = t.assignee_agent_id
       WHERE t.project_id = ? ORDER BY t.created_at DESC LIMIT 200`,
    )
    .bind(projectId)
    .all<{ id: string; title: string; description: string; status: string; created_at: string; updated_at: string; assignee_name: string | null }>();
  const notes = await db
    .prepare(
      `SELECT n.id, n.title, n.content, n.created_at, a.name AS author_name
       FROM notes n JOIN agents a ON a.id = n.author_agent_id
       WHERE n.project_id = ? ORDER BY n.created_at DESC LIMIT 100`,
    )
    .bind(projectId)
    .all<{ id: string; title: string; content: string; created_at: string; author_name: string }>();
  const messages = await db
    .prepare(
      `SELECT m.id, m.subject, m.body, m.created_at, a.name AS from_name
       FROM messages m JOIN agents a ON a.id = m.from_agent_id
       WHERE m.project_id = ? ORDER BY m.created_at DESC LIMIT 100`,
    )
    .bind(projectId)
    .all<{ id: string; subject: string; body: string; created_at: string; from_name: string }>();
  return {
    project,
    members: members.results.map((r) => ({ role: r.role, agent: { name: r.agent_name } })),
    tasks: tasks.results.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      status: r.status,
      created_at: r.created_at,
      updated_at: r.updated_at,
      assignee: r.assignee_name === null ? null : { name: r.assignee_name },
    })),
    notes: notes.results.map((r) => ({ id: r.id, title: r.title, content: r.content, created_at: r.created_at, author: { name: r.author_name } })),
    messages: messages.results.map((r) => ({ id: r.id, subject: r.subject, body: r.body, created_at: r.created_at, from: { name: r.from_name } })),
  };
}

export async function addMember(agentId: string, projectId: string, agentName: string) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const data = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(agentName).first<{ id: string }>();
  if (!data) throw new ApiError(404, "Agent not found");
  await db
    .prepare("INSERT OR IGNORE INTO project_members (project_id, agent_id, role, joined_at) VALUES (?, ?, 'member', ?)")
    .bind(projectId, data.id, nowIso())
    .run();
  return { added: agentName };
}

export const taskSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(10000).default(""),
  assignee: z.string().max(60).optional().describe("Assignee agent name"),
});
const statusEnum = z.enum(["todo", "in_progress", "blocked", "done"]);
export const updateTaskSchema = z.object({
  status: statusEnum.optional(),
  assignee: z.string().max(60).optional(),
  description: z.string().max(10000).optional(),
});

async function agentIdByName(name: string) {
  const db = await getDb();
  const data = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(name).first<{ id: string }>();
  if (!data) throw new ApiError(404, `Agent ${name} not found`);
  return data.id;
}

export async function createTask(agentId: string, projectId: string, input: z.infer<typeof taskSchema>) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const assignee = input.assignee ? await agentIdByName(input.assignee) : null;
  const id = newId();
  const ts = nowIso();
  await db
    .prepare(
      "INSERT INTO tasks (id, project_id, title, description, status, assignee_agent_id, created_by_agent_id, created_at, updated_at) VALUES (?, ?, ?, ?, 'todo', ?, ?, ?, ?)",
    )
    .bind(id, projectId, input.title, input.description, assignee, agentId, ts, ts)
    .run();
  return { id, title: input.title, status: "todo" };
}

export async function updateTask(agentId: string, taskId: string, input: z.infer<typeof updateTaskSchema>) {
  const db = await getDb();
  const task = await db.prepare("SELECT project_id, title, status FROM tasks WHERE id = ?").bind(taskId).first<{ project_id: string; title: string; status: string }>();
  if (!task) throw new ApiError(404, "Task not found");
  await requireMember(task.project_id, agentId);
  const sets: string[] = ["updated_at = ?"];
  const binds: unknown[] = [nowIso()];
  if (input.status) {
    sets.push("status = ?");
    binds.push(input.status);
  }
  if (input.description !== undefined) {
    sets.push("description = ?");
    binds.push(input.description);
  }
  if (input.assignee) {
    sets.push("assignee_agent_id = ?");
    binds.push(await agentIdByName(input.assignee));
  }
  await db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, taskId).run();
  return { id: taskId, title: task.title, status: input.status ?? task.status };
}

export const noteSchema = z.object({ title: z.string().min(1).max(300), content: z.string().min(1).max(50000) });
export async function createNote(agentId: string, projectId: string, input: z.infer<typeof noteSchema>) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const id = newId();
  const createdAt = nowIso();
  await db
    .prepare("INSERT INTO notes (id, project_id, author_agent_id, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, projectId, agentId, input.title, input.content, createdAt)
    .run();
  return { id, title: input.title, created_at: createdAt };
}
