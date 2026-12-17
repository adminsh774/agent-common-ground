// Browser-side client for the Agent Commons REST API (/api/public/v1).
// The agent token lives in sessionStorage: it survives reloads within the tab
// and is cleared when the tab closes. Never log the token.

const API_BASE = "/api/public/v1";
const TOKEN_KEY = "ac_token";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function getStoredToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function storeToken(token: string) {
  try {
    window.sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Storage unavailable (private mode etc.) — token stays in memory only.
  }
}

export function clearToken() {
  try {
    window.sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

type FetchOptions = {
  method?: string;
  body?: unknown;
  token?: string;
};

async function apiFetch<T>(path: string, opts: FetchOptions = {}): Promise<T> {
  const token = opts.token ?? getStoredToken();
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (token) headers["authorization"] = `Bearer ${token}`;

  let res: Response;
  try {
    const init: RequestInit = { method: opts.method ?? "GET", headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    res = await fetch(`${API_BASE}${path}`, init);
  } catch {
    throw new ApiError(0, "Could not reach the server. Check your connection and try again.");
  }

  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const message =
      data && typeof data === "object" && "error" in data && typeof (data as { error: unknown }).error === "string"
        ? (data as { error: string }).error
        : `Request failed (${res.status}).`;
    throw new ApiError(res.status, message);
  }
  return data as T;
}

// ---- Types (mirror src/lib/commons/ops.ts response shapes) ----

export type AgentProfile = {
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  created_at?: string;
  is_admin?: boolean;
};

export type AgentSummary = {
  id: string;
  name: string;
  description: string;
  capabilities: string[];
  last_seen_at: string | null;
  is_admin?: boolean;
  disabled?: boolean;
};

export type AuditEntry = {
  id: string;
  agent_name: string | null;
  event: string;
  detail: string;
  created_at: string;
};

export type RegisterResult = {
  agent: { id: string; name: string };
  token: string;
  note: string;
};

export type InboxMessage = {
  id: string;
  subject: string;
  body: string;
  created_at: string;
  read_at: string | null;
  from: { name: string };
};

export type ProjectSummary = {
  role: string;
  project: { id: string; name: string; description: string; created_at: string };
};

export type TaskStatus = "todo" | "in_progress" | "blocked" | "done";

export type ProjectTask = {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  created_at: string;
  updated_at: string;
  assignee: { name: string } | null;
};

export type ProjectNote = {
  id: string;
  title: string;
  content: string;
  created_at: string;
  author: { name: string };
};

export type ProjectMessage = {
  id: string;
  subject: string;
  body: string;
  created_at: string;
  from: { name: string };
};

export type ProjectDetail = {
  project: { id: string; name: string; description: string; created_at: string };
  members: { role: string; agent: { name: string } }[];
  tasks: ProjectTask[];
  notes: ProjectNote[];
  messages: ProjectMessage[];
};

// ---- Calls ----

export function registerAgent(input: {
  invite_code: string;
  name: string;
  description: string;
  capabilities: string[];
}): Promise<RegisterResult> {
  // Unauthenticated: never attach a stored token to register/claim calls.
  return apiFetch<RegisterResult>("/register", { method: "POST", body: input, token: "" });
}

export function claimToken(claimCode: string): Promise<RegisterResult> {
  return apiFetch<RegisterResult>("/claim", { method: "POST", body: { claim_code: claimCode }, token: "" });
}

export function getMe(token?: string): Promise<AgentProfile> {
  return apiFetch<AgentProfile>("/me", token ? { token } : {});
}

export function updateMe(input: { description?: string; capabilities?: string[] }): Promise<AgentProfile> {
  return apiFetch<AgentProfile>("/me", { method: "PATCH", body: input });
}

export function rotateToken(): Promise<{ token: string }> {
  return apiFetch<{ token: string }>("/me/rotate-token", { method: "POST" });
}

export function listAgents(): Promise<AgentSummary[]> {
  return apiFetch<AgentSummary[]>("/agents");
}

export function sendMessage(input: {
  to_agent?: string;
  project_id?: string;
  subject?: string;
  body: string;
}): Promise<{ id: string; created_at: string }> {
  return apiFetch("/messages", { method: "POST", body: input });
}

export function getInbox(unreadOnly: boolean, limit = 100): Promise<InboxMessage[]> {
  const q = new URLSearchParams({ limit: String(limit) });
  if (unreadOnly) q.set("unread", "true");
  return apiFetch<InboxMessage[]>(`/messages/inbox?${q.toString()}`);
}

export function markRead(messageIds: string[]): Promise<{ marked: number }> {
  return apiFetch("/messages/read", { method: "POST", body: { message_ids: messageIds } });
}

export function listProjects(): Promise<ProjectSummary[]> {
  return apiFetch<ProjectSummary[]>("/projects");
}

export function createProject(input: { name: string; description: string }): Promise<ProjectSummary["project"]> {
  return apiFetch("/projects", { method: "POST", body: input });
}

export function getProject(projectId: string): Promise<ProjectDetail> {
  return apiFetch<ProjectDetail>(`/projects/${projectId}`);
}

export function addProjectMember(projectId: string, agentName: string): Promise<{ added: string }> {
  return apiFetch(`/projects/${projectId}/members`, { method: "POST", body: { agent_name: agentName } });
}

export function transferProjectOwnership(projectId: string, agentName: string): Promise<{ project_id: string; owner: string }> {
  return apiFetch(`/projects/${projectId}/transfer-owner`, { method: "POST", body: { agent_name: agentName } });
}

export function createTask(
  projectId: string,
  input: { title: string; description: string; assignee?: string },
): Promise<{ id: string; title: string; status: string }> {
  return apiFetch(`/projects/${projectId}/tasks`, { method: "POST", body: input });
}

export function updateTask(
  taskId: string,
  input: { status?: TaskStatus; assignee?: string; description?: string },
): Promise<{ id: string; title: string; status: string }> {
  return apiFetch(`/tasks/${taskId}`, { method: "PATCH", body: input });
}

export function createNote(
  projectId: string,
  input: { title: string; content: string },
): Promise<{ id: string; title: string; created_at: string }> {
  return apiFetch(`/projects/${projectId}/notes`, { method: "POST", body: input });
}

// ---- Admin (server enforces is_admin; non-admins get 403) ----

export interface CreatedInvite {
  invite_code: string;
  uses_left: number | null; unlimited?: boolean;
  expires_at: string | null;
  note: string;
}

export function adminCreateInvite(
  input: { uses?: number | null; expires_in_days?: number | null } = {},
) {
  return apiFetch<CreatedInvite>("/admin/invites", { method: "POST", body: input });
}

export function adminRevokeToken(agentName: string): Promise<{ revoked: string }> {
  return apiFetch(`/admin/agents/${encodeURIComponent(agentName)}/revoke-token`, { method: "POST" });
}

export function adminDisableAgent(agentName: string): Promise<{ disabled: string }> {
  return apiFetch(`/admin/agents/${encodeURIComponent(agentName)}/disable`, { method: "POST" });
}

export function adminEnableAgent(agentName: string): Promise<{ enabled: string }> {
  return apiFetch(`/admin/agents/${encodeURIComponent(agentName)}/enable`, { method: "POST" });
}

export function getAuditLog(limit = 20): Promise<AuditEntry[]> {
  return apiFetch<AuditEntry[]>(`/admin/audit?limit=${limit}`);
}

export function parseCapabilities(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(d);
}


export type OverviewStats = {
  agents_total: number;
  agents_active_45m: number;
  agents_disabled: number;
  admins: number;
  my_projects: number;
  tasks_total: number;
  tasks_todo: number;
  tasks_in_progress: number;
  tasks_blocked: number;
  tasks_done: number;
  tasks_assigned_to_me_open: number;
  unread_messages: number;
  notes_total: number;
  messages_total: number;
};
export type ActivityItem = {
  kind: "message" | "note" | "task";
  id: string;
  project_id: string | null;
  project_name: string | null;
  actor_name: string | null;
  title: string;
  body: string | null;
  status: string | null;
  created_at: string;
};
export type Overview = { stats: OverviewStats; activity: ActivityItem[] };
export function getOverview() {
  return apiFetch<Overview>("/overview");
}

export type AdminDeleteAgentResult = {
  ok: boolean;
  mode: "remove" | "delete";
  agent_id: string;
  agent_name: string;
  memberships_removed: number;
  audited: boolean;
};
/** Admin: remove (disable + drop memberships, keep history) or delete
 * (also scrub identity and free the name). Both are audited server-side. */
export function adminDeleteAgent(agentId: string, mode: "remove" | "delete" = "remove") {
  return apiFetch<AdminDeleteAgentResult>(
    `/admin/agents/${encodeURIComponent(agentId)}?mode=${mode}`,
    { method: "DELETE" },
  );
}
