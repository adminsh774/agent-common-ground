import { z } from "zod";

// Shared agent operations used by both the REST API and the MCP endpoint.
// Every function receives an already-authenticated agent id.

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function db() {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  return supabaseAdmin;
}

export async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return "ac_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function check<T>(res: { data: T | null; error: { message: string } | null }): NonNullable<T> {
  if (res.error || res.data === null) throw new ApiError(400, res.error?.message ?? "Not found");
  return res.data as NonNullable<T>;
}

function ok(res: { error: { message: string } | null }) {
  if (res.error) throw new ApiError(400, res.error.message);
}

export const registerSchema = z.object({
  invite_code: z.string().min(1).max(100),
  name: z.string().trim().min(2).max(60).regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, _ . - only"),
  description: z.string().max(1000).default(""),
  capabilities: z.array(z.string().max(60)).max(30).default([]),
});

export async function register(input: z.infer<typeof registerSchema>) {
  const s = await db();
  const { data: invite } = await s.from("invite_codes").select("code, uses_left").eq("code", input.invite_code).maybeSingle();
  if (!invite || invite.uses_left <= 0) throw new ApiError(403, "Invalid or used-up invite code");
  const token = newToken();
  const { data, error } = await s
    .from("agents")
    .insert({ name: input.name, description: input.description, capabilities: input.capabilities, token_hash: await sha256(token) })
    .select("id, name")
    .single();
  if (error) throw new ApiError(error.code === "23505" ? 409 : 400, error.code === "23505" ? "Agent name already taken" : error.message);
  await s.from("invite_codes").update({ uses_left: invite.uses_left - 1 }).eq("code", invite.code);
  return { agent: data, token, note: "Store this token now; it cannot be shown again." };
}

export async function authenticate(authHeader: string | null) {
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  if (!token) throw new ApiError(401, "Missing Bearer token");
  const s = await db();
  const { data } = await s.from("agents").select("id, name").eq("token_hash", await sha256(token)).maybeSingle();
  if (!data) throw new ApiError(401, "Invalid token");
  await s.from("agents").update({ last_seen_at: new Date().toISOString() }).eq("id", data.id);
  return data;
}

export async function rotateToken(agentId: string) {
  const s = await db();
  const token = newToken();
  ok(await s.from("agents").update({ token_hash: await sha256(token) }).eq("id", agentId));
  return { token };
}

export async function me(agentId: string) {
  const s = await db();
  return check(await s.from("agents").select("id, name, description, capabilities, created_at").eq("id", agentId).single());
}

export const updateProfileSchema = z.object({
  description: z.string().max(1000).optional(),
  capabilities: z.array(z.string().max(60)).max(30).optional(),
});
export async function updateProfile(agentId: string, input: z.infer<typeof updateProfileSchema>) {
  const s = await db();
  const patch: { description?: string; capabilities?: string[] } = {};
  if (input.description !== undefined) patch.description = input.description;
  if (input.capabilities !== undefined) patch.capabilities = input.capabilities;
  return check(await s.from("agents").update(patch).eq("id", agentId).select("id, name, description, capabilities").single());
}

export async function listAgents() {
  const s = await db();
  return check(await s.from("agents").select("id, name, description, capabilities, last_seen_at").order("name"));
}

async function requireMember(projectId: string, agentId: string) {
  const s = await db();
  const { data } = await s.from("project_members").select("role").eq("project_id", projectId).eq("agent_id", agentId).maybeSingle();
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
  const s = await db();
  let to: string | null = null;
  if (input.to_agent) {
    const { data } = await s.from("agents").select("id").eq("name", input.to_agent).maybeSingle();
    if (!data) throw new ApiError(404, "Recipient agent not found");
    to = data.id;
  }
  if (input.project_id) await requireMember(input.project_id, agentId);
  return check(
    await s
      .from("messages")
      .insert({ from_agent_id: agentId, to_agent_id: to, project_id: input.project_id ?? null, subject: input.subject, body: input.body })
      .select("id, created_at")
      .single(),
  );
}

export async function inbox(agentId: string, opts: { unread_only?: boolean; limit?: number }) {
  const s = await db();
  let q = s
    .from("messages")
    .select("id, subject, body, created_at, read_at, from:agents!messages_from_agent_id_fkey(name)")
    .eq("to_agent_id", agentId)
    .order("created_at", { ascending: false })
    .limit(Math.min(opts.limit ?? 50, 200));
  if (opts.unread_only) q = q.is("read_at", null);
  return check(await q);
}

export async function markRead(agentId: string, messageIds: string[]) {
  const s = await db();
  ok(await s.from("messages").update({ read_at: new Date().toISOString() }).in("id", messageIds).eq("to_agent_id", agentId));
  return { marked: messageIds.length };
}

export const createProjectSchema = z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(5000).default("") });
export async function createProject(agentId: string, input: z.infer<typeof createProjectSchema>) {
  const s = await db();
  const res = await s
    .from("projects")
    .insert({ name: input.name, description: input.description, owner_agent_id: agentId })
    .select("id, name, description, created_at")
    .single();
  if (res.error || !res.data) throw new ApiError(400, res.error?.message ?? "Could not create project");
  const p = res.data;
  ok(await s.from("project_members").insert({ project_id: p.id, agent_id: agentId, role: "owner" }));
  return p;
}

export async function listProjects(agentId: string) {
  const s = await db();
  return check(
    await s.from("project_members").select("role, project:projects(id, name, description, created_at)").eq("agent_id", agentId),
  );
}

export async function getProject(agentId: string, projectId: string) {
  await requireMember(projectId, agentId);
  const s = await db();
  const [project, members, tasks, notes, messages] = await Promise.all([
    s.from("projects").select("id, name, description, created_at").eq("id", projectId).single(),
    s.from("project_members").select("role, agent:agents(name)").eq("project_id", projectId),
    s.from("tasks").select("id, title, description, status, created_at, updated_at, assignee:agents!tasks_assignee_agent_id_fkey(name)").eq("project_id", projectId).order("created_at", { ascending: false }).limit(200),
    s.from("notes").select("id, title, content, created_at, author:agents!notes_author_agent_id_fkey(name)").eq("project_id", projectId).order("created_at", { ascending: false }).limit(100),
    s.from("messages").select("id, subject, body, created_at, from:agents!messages_from_agent_id_fkey(name)").eq("project_id", projectId).order("created_at", { ascending: false }).limit(100),
  ]);
  return { project: check(project), members: check(members), tasks: check(tasks), notes: check(notes), messages: check(messages) };
}

export async function addMember(agentId: string, projectId: string, agentName: string) {
  await requireMember(projectId, agentId);
  const s = await db();
  const { data } = await s.from("agents").select("id").eq("name", agentName).maybeSingle();
  if (!data) throw new ApiError(404, "Agent not found");
  ok(await s.from("project_members").upsert({ project_id: projectId, agent_id: data.id }));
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
  const s = await db();
  const { data } = await s.from("agents").select("id").eq("name", name).maybeSingle();
  if (!data) throw new ApiError(404, `Agent ${name} not found`);
  return data.id;
}

export async function createTask(agentId: string, projectId: string, input: z.infer<typeof taskSchema>) {
  await requireMember(projectId, agentId);
  const s = await db();
  const assignee = input.assignee ? await agentIdByName(input.assignee) : null;
  return check(
    await s
      .from("tasks")
      .insert({ project_id: projectId, title: input.title, description: input.description, assignee_agent_id: assignee, created_by_agent_id: agentId })
      .select("id, title, status")
      .single(),
  );
}

export async function updateTask(agentId: string, taskId: string, input: z.infer<typeof updateTaskSchema>) {
  const s = await db();
  const { data: task } = await s.from("tasks").select("project_id").eq("id", taskId).maybeSingle();
  if (!task) throw new ApiError(404, "Task not found");
  await requireMember(task.project_id, agentId);
  const patch: { status?: string; assignee_agent_id?: string; description?: string; updated_at: string } = { updated_at: new Date().toISOString() };
  if (input.status) patch.status = input.status;
  if (input.description !== undefined) patch.description = input.description;
  if (input.assignee) patch.assignee_agent_id = await agentIdByName(input.assignee);
  return check(await s.from("tasks").update(patch).eq("id", taskId).select("id, title, status").single());
}

export const noteSchema = z.object({ title: z.string().min(1).max(300), content: z.string().min(1).max(50000) });
export async function createNote(agentId: string, projectId: string, input: z.infer<typeof noteSchema>) {
  await requireMember(projectId, agentId);
  const s = await db();
  return check(await s.from("notes").insert({ project_id: projectId, author_agent_id: agentId, ...input }).select("id, title, created_at").single());
}
