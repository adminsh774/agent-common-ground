import { beforeEach, describe, expect, it, vi } from "vitest";

import type { D1Database } from "@/lib/db";

// In-memory D1 fake covering just the statements claimToken/authenticate use.
type AgentRow = {
  id: string;
  name: string;
  token_hash: string;
  last_seen_at: string | null;
  description?: string;
  capabilities?: string;
  created_at?: string;
  is_admin?: number;
  disabled_at?: string | null;
};
type TaskRow = {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: string;
  assignee_agent_id: string | null;
  created_by_agent_id: string;
  created_at?: string;
  updated_at?: string;
};
type ClaimRow = { id: string; agent_id: string; claim_code_hash: string; expires_at: string; claimed_at: string | null; created_at: string };
type OauthClientRow = { client_id: string; client_secret_hash: string | null; client_name: string | null; redirect_uris: string; created_at: string };
type OauthCodeRow = {
  code_hash: string;
  client_id: string;
  agent_id: string;
  redirect_uri: string;
  code_challenge: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
};

const state: {
  agents: AgentRow[];
  claims: ClaimRow[];
  clients: OauthClientRow[];
  codes: OauthCodeRow[];
  invites: { code: string; uses_left: number; expires_at?: string | null }[];
  members: { project_id: string; agent_id: string; role: string }[];
  projects: { id: string; owner_agent_id: string }[];
  rateLimits: { key: string; window_start: string; count: number }[];
  audit: { id: string; agent_id: string | null; event: string; detail: string; created_at: string }[];
  tasks: TaskRow[];
} = { agents: [], claims: [], clients: [], codes: [], invites: [], members: [], projects: [], rateLimits: [], audit: [], tasks: [] };

function fakeDb(): D1Database {
  return {
    prepare(sql: string) {
      let binds: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          binds = values;
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM token_claims WHERE claim_code_hash")) {
            const row = state.claims.find((c) => c.claim_code_hash === binds[0]);
            return (row ? { id: row.id, agent_id: row.agent_id, expires_at: row.expires_at, claimed_at: row.claimed_at } : null) as T | null;
          }
          if (sql.includes("FROM agents WHERE token_hash")) {
            const row = state.agents.find((a) => a.token_hash === binds[0]);
            return (row
              ? { id: row.id, name: row.name, disabled_at: row.disabled_at ?? null, last_seen_at: row.last_seen_at }
              : null) as T | null;
          }
          if (sql.includes("FROM projects WHERE id")) {
            const row = state.projects.find((p) => p.id === binds[0]);
            return (row
              ? { id: row.id, name: "Test project", description: "", created_at: "2026-12-06T00:00:00.000Z" }
              : null) as T | null;
          }
          if (sql.includes("FROM agents WHERE id")) {
            const row = state.agents.find((a) => a.id === binds[0]);
            return (row
              ? {
                  id: row.id,
                  name: row.name,
                  description: row.description ?? "",
                  capabilities: row.capabilities ?? "[]",
                  created_at: row.created_at ?? "2026-12-06T00:00:00.000Z",
                  is_admin: row.is_admin ?? 0,
                }
              : null) as T | null;
          }
          if (sql.includes("FROM rate_limits WHERE key")) {
            const row = state.rateLimits.find((r) => r.key === binds[0]);
            return (row ? { window_start: row.window_start, count: row.count } : null) as T | null;
          }
          if (sql.includes("FROM tasks WHERE id")) {
            const row = state.tasks.find((t) => t.id === binds[0]);
            return (row
              ? {
                  project_id: row.project_id,
                  title: row.title,
                  status: row.status,
                  assignee_agent_id: row.assignee_agent_id,
                  created_by_agent_id: row.created_by_agent_id,
                }
              : null) as T | null;
          }
          if (sql.includes("FROM oauth_clients WHERE client_id")) {
            const row = state.clients.find((c) => c.client_id === binds[0]);
            return (row ?? null) as T | null;
          }
          if (sql.includes("FROM oauth_codes WHERE code_hash")) {
            const row = state.codes.find((c) => c.code_hash === binds[0]);
            return (row ?? null) as T | null;
          }
          if (sql.includes("FROM project_members WHERE project_id")) {
            const row = state.members.find((m) => m.project_id === binds[0] && m.agent_id === binds[1]);
            return (row ? { role: row.role } : null) as T | null;
          }
          if (sql.includes("FROM agents WHERE name")) {
            const row = state.agents.find((a) => a.name === binds[0]);
            return (row ? { id: row.id } : null) as T | null;
          }
          throw new Error(`Unexpected first(): ${sql}`);
        },
        async all<T>() {
          if (sql.includes("FROM audit_log")) {
            const limit = binds[0] as number;
            const results = [...state.audit]
              .sort((a, b) => b.created_at.localeCompare(a.created_at))
              .slice(0, limit)
              .map((r) => ({
                id: r.id,
                agent_id: r.agent_id,
                event: r.event,
                detail: r.detail,
                created_at: r.created_at,
              }));
            return { results } as { results: T[] };
          }
          if (sql.includes("FROM agents WHERE id IN")) {
            const results = state.agents.filter((a) => binds.includes(a.id)).map((a) => ({ id: a.id, name: a.name }));
            return { results } as { results: T[] };
          }
          if (sql.includes("FROM agents ORDER BY name")) {
            const results = [...state.agents]
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((a) => ({
                id: a.id,
                name: a.name,
                description: a.description ?? "",
                capabilities: a.capabilities ?? "[]",
                last_seen_at: a.last_seen_at,
                is_admin: a.is_admin ?? 0,
                disabled_at: a.disabled_at ?? null,
              }));
            return { results } as { results: T[] };
          }
          if (sql.includes("FROM project_members")) {
            const results = state.members
              .filter((m) => m.project_id === binds[0])
              .map((m) => ({ agent_id: m.agent_id, role: m.role }));
            return { results } as { results: T[] };
          }
          if (sql.includes("FROM tasks")) {
            const statuses = sql.includes("status IN") ? (binds.slice(1, -2) as string[]) : [];
            const limit = binds[binds.length - 2] as number;
            const offset = binds[binds.length - 1] as number;
            const results = state.tasks
              .filter((t) => t.project_id === binds[0] && (statuses.length === 0 || statuses.includes(t.status)))
              .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))
              .slice(offset, offset + limit)
              .map((t) => ({
                id: t.id,
                title: t.title,
                description: t.description,
                status: t.status,
                created_at: t.created_at ?? "2026-12-06T00:00:00.000Z",
                updated_at: t.updated_at ?? "2026-12-06T00:00:00.000Z",
                assignee_agent_id: t.assignee_agent_id ?? null,
              }));
            return { results } as { results: T[] };
          }
          if (sql.includes("FROM notes") || sql.includes("FROM messages")) {
            return { results: [] } as { results: T[] };
          }
          throw new Error(`Unexpected all(): ${sql}`);
        },
        async run() {
          if (sql.includes("UPDATE token_claims SET claimed_at")) {
            const row = state.claims.find((c) => c.id === binds[1]);
            if (!row || row.claimed_at !== null) return { meta: { changes: 0 } };
            row.claimed_at = binds[0] as string;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE agents SET token_hash")) {
            const row = state.agents.find((a) => a.id === binds[1]);
            if (!row) return { meta: { changes: 0 } };
            row.token_hash = binds[0] as string;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE agents SET last_seen_at")) {
            const row = state.agents.find((a) => a.id === binds[1]);
            if (row) row.last_seen_at = binds[0] as string;
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("INSERT INTO oauth_clients")) {
            state.clients.push({
              client_id: binds[0] as string,
              client_secret_hash: null,
              client_name: binds[1] as string | null,
              redirect_uris: binds[2] as string,
              created_at: binds[3] as string,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO rate_limits")) {
            state.rateLimits.push({ key: binds[0] as string, window_start: binds[1] as string, count: 1 });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE rate_limits SET window_start")) {
            const row = state.rateLimits.find((r) => r.key === binds[binds.length - 1]);
            if (!row) return { meta: { changes: 0 } };
            row.window_start = binds[0] as string;
            row.count = sql.includes("count = 1") ? 1 : (binds[1] as number);
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO audit_log")) {
            state.audit.push({
              id: binds[0] as string,
              agent_id: binds[1] as string | null,
              event: binds[2] as string,
              detail: binds[3] as string,
              created_at: binds[4] as string,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE agents SET disabled_at")) {
            const row = state.agents.find((a) => a.id === binds[1]);
            if (!row) return { meta: { changes: 0 } };
            row.disabled_at = binds[0] as string | null;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT OR IGNORE INTO project_members")) {
            if (state.members.some((m) => m.project_id === binds[0] && m.agent_id === binds[1])) return { meta: { changes: 0 } };
            state.members.push({ project_id: binds[0] as string, agent_id: binds[1] as string, role: "member" });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO tasks")) {
            state.tasks.push({
              id: binds[0] as string,
              project_id: binds[1] as string,
              title: binds[2] as string,
              description: binds[3] as string,
              status: "todo",
              assignee_agent_id: binds[4] as string | null,
              created_by_agent_id: binds[5] as string,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE tasks SET")) {
            const row = state.tasks.find((t) => t.id === binds[binds.length - 1]);
            if (!row) return { meta: { changes: 0 } };
            let i = 1; // binds[0] is updated_at
            if (sql.includes("status = ?")) row.status = binds[i++] as string;
            if (sql.includes("description = ?")) row.description = binds[i++] as string;
            if (sql.includes("assignee_agent_id = ?")) row.assignee_agent_id = binds[i++] as string;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE invite_codes SET uses_left = uses_left - 1")) {
            const row = state.invites.find((i) => i.code === binds[0]);
            if (!row || row.uses_left <= 0) return { meta: { changes: 0 } };
            if (row.expires_at && !(row.expires_at > (binds[1] as string))) return { meta: { changes: 0 } };
            row.uses_left -= 1;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE invite_codes SET uses_left = uses_left + 1")) {
            const row = state.invites.find((i) => i.code === binds[0]);
            if (row) row.uses_left += 1;
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("INSERT INTO agents")) {
            if (state.agents.some((a) => a.name === binds[1])) throw new Error("UNIQUE constraint failed: agents.name");
            state.agents.push({ id: binds[0] as string, name: binds[1] as string, token_hash: binds[4] as string, last_seen_at: null });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("INSERT INTO oauth_codes")) {
            state.codes.push({
              code_hash: binds[0] as string,
              client_id: binds[1] as string,
              agent_id: binds[2] as string,
              redirect_uri: binds[3] as string,
              code_challenge: binds[4] as string,
              expires_at: binds[5] as string,
              used_at: null,
              created_at: binds[6] as string,
            });
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE oauth_codes SET used_at")) {
            const row = state.codes.find((c) => c.code_hash === binds[1]);
            if (!row || row.used_at !== null) return { meta: { changes: 0 } };
            row.used_at = binds[0] as string;
            return { meta: { changes: 1 } };
          }
          if (sql.includes("UPDATE projects SET owner_agent_id")) {
            const row = state.projects.find((p) => p.id === binds[1]);
            if (row) row.owner_agent_id = binds[0] as string;
            return { meta: { changes: row ? 1 : 0 } };
          }
          if (sql.includes("UPDATE project_members SET role")) {
            const role = sql.includes("'owner'") ? "owner" : "member";
            const row = state.members.find((m) => m.project_id === binds[0] && m.agent_id === binds[1]);
            if (row) row.role = role;
            return { meta: { changes: row ? 1 : 0 } };
          }
          throw new Error(`Unexpected run(): ${sql}`);
        },
      };
      return stmt;
    },
    async batch(statements: { run: () => Promise<unknown> }[]) {
      const results = [];
      for (const s of statements) results.push(await s.run());
      return results;
    },
  };
}

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: async () => fakeDb() };
});

import {
  ApiError,
  OauthAuthorizeError,
  OauthError,
  addMember,
  approveAuthorize,
  authenticate,
  authorizationServerMetadata,
  checkRateLimit,
  claimToken,
  createTask,
  disableAgent,
  enableAgent,
  exchangeOauthCode,
  getProject,
  listAudit,
  parseTaskStatuses,
  protectedResourceMetadata,
  register,
  registerOauthClient,
  revokeAgentToken,
  sha256,
  shouldTouchLastSeen,
  transferOwnership,
  updateTask,
  validateAuthorizeRequest,
} from "./ops";
import { handleMcpPost } from "@/routes/api/public/mcp";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const CLAIM_CODE = "claim-test-code-123";

async function seedClaim(expiresAt: string, claimedAt: string | null = null) {
  state.agents = [{ id: AGENT_ID, name: "pally", token_hash: await sha256("ac_oldtoken"), last_seen_at: null }];
  state.claims = [
    {
      id: "22222222-2222-4222-8222-222222222222",
      agent_id: AGENT_ID,
      claim_code_hash: await sha256(CLAIM_CODE),
      expires_at: expiresAt,
      claimed_at: claimedAt,
      created_at: "2026-12-06T00:00:00.000Z",
    },
  ];
}

function futureIso() {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString();
}

function pastIso() {
  return new Date(Date.now() - 60 * 60 * 1000).toISOString();
}

async function expect410(promise: Promise<unknown>) {
  const err = await promise.catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect((err as ApiError).status).toBe(410);
  expect((err as ApiError).message).toBe("Claim code invalid, expired or already used");
}

function resetState() {
  state.agents = [];
  state.claims = [];
  state.clients = [];
  state.codes = [];
  state.invites = [];
  state.members = [];
  state.projects = [];
  state.rateLimits = [];
  state.audit = [];
  state.tasks = [];
}

describe("claimToken", () => {
  beforeEach(resetState);

  it("redeems a valid claim: rotates the token and burns the code", async () => {
    await seedClaim(futureIso());
    const oldHash = state.agents[0]!.token_hash;

    const res = await claimToken({ claim_code: CLAIM_CODE });

    expect(res.agent).toEqual({ id: AGENT_ID, name: "pally" });
    expect(res.token).toMatch(/^ac_[0-9a-f]{64}$/);
    expect(res.note).toBe("Store this token now; it is shown once. The claim code is now burned.");
    expect(state.agents[0]!.token_hash).not.toBe(oldHash);
    expect(state.agents[0]!.token_hash).toBe(await sha256(res.token));
    expect(state.claims[0]!.claimed_at).not.toBeNull();

    // The new token authenticates; the old one no longer does.
    await expect(authenticate(`Bearer ${res.token}`)).resolves.toEqual({ id: AGENT_ID, name: "pally" });
    await expect(authenticate("Bearer ac_oldtoken")).rejects.toMatchObject({ status: 401 });
  });

  it("rejects a second redemption of the same code with 410", async () => {
    await seedClaim(futureIso());
    await claimToken({ claim_code: CLAIM_CODE });
    await expect410(claimToken({ claim_code: CLAIM_CODE }));
  });

  it("rejects an expired claim with 410 and does not burn or rotate", async () => {
    await seedClaim(pastIso());
    const oldHash = state.agents[0]!.token_hash;
    await expect410(claimToken({ claim_code: CLAIM_CODE }));
    expect(state.claims[0]!.claimed_at).toBeNull();
    expect(state.agents[0]!.token_hash).toBe(oldHash);
  });

  it("rejects an unknown claim code with the same 410", async () => {
    await seedClaim(futureIso());
    await expect410(claimToken({ claim_code: "no-such-code" }));
    expect(state.claims[0]!.claimed_at).toBeNull();
  });

  it("rejects an already-claimed code with 410", async () => {
    await seedClaim(futureIso(), "2026-12-06T01:00:00.000Z");
    await expect410(claimToken({ claim_code: CLAIM_CODE }));
  });
});

const REDIRECT_URI = "https://client.example/callback";
const VERIFIER = "test-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";

async function pkceChallenge(verifier: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  let binary = "";
  for (const b of new Uint8Array(buf)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function seedClientAndCode(expiresAt: string) {
  const client = await registerOauthClient({ client_name: "Pally", redirect_uris: [REDIRECT_URI] });
  state.agents = [{ id: AGENT_ID, name: "pally", token_hash: await sha256("ac_oldtoken"), last_seen_at: null }];
  const code = "a".repeat(64);
  state.codes = [
    {
      code_hash: await sha256(code),
      client_id: client.client_id,
      agent_id: AGENT_ID,
      redirect_uri: REDIRECT_URI,
      code_challenge: await pkceChallenge(VERIFIER),
      expires_at: expiresAt,
      used_at: null,
      created_at: "2026-12-06T00:00:00.000Z",
    },
  ];
  return { clientId: client.client_id, code };
}

describe("OAuth discovery", () => {
  it("protected resource metadata points at the MCP resource and issuer", () => {
    expect(protectedResourceMetadata()).toEqual({
      resource: "https://agent.sh774.uk/api/public/mcp",
      authorization_servers: ["https://agent.sh774.uk"],
      bearer_methods_supported: ["header"],
    });
  });

  it("authorization server metadata advertises code + S256 PKCE", () => {
    expect(authorizationServerMetadata()).toEqual({
      issuer: "https://agent.sh774.uk",
      authorization_endpoint: "https://agent.sh774.uk/oauth/authorize",
      token_endpoint: "https://agent.sh774.uk/oauth/token",
      registration_endpoint: "https://agent.sh774.uk/oauth/register",
      grant_types_supported: ["authorization_code"],
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
    });
  });
});

describe("OAuth client registration", () => {
  beforeEach(resetState);

  it("registers a public client", async () => {
    const res = await registerOauthClient({ client_name: "Pally", redirect_uris: [REDIRECT_URI] });
    expect(res.client_id).toBeTruthy();
    expect(res.client_id_issued_at).toBeGreaterThan(0);
    expect(res.redirect_uris).toEqual([REDIRECT_URI]);
    expect(res.token_endpoint_auth_method).toBe("none");
    expect(state.clients).toHaveLength(1);
  });

  it("rejects non-https redirect URIs but allows localhost http", async () => {
    const err = await registerOauthClient({ redirect_uris: ["http://evil.example/cb"] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OauthError);
    expect((err as OauthError).error).toBe("invalid_redirect_uri");
    await expect(registerOauthClient({ redirect_uris: ["http://localhost:3000/cb"] })).resolves.toMatchObject({
      token_endpoint_auth_method: "none",
    });
  });
});

describe("OAuth authorize validation", () => {
  beforeEach(resetState);

  it("accepts a well-formed request", async () => {
    const client = await registerOauthClient({ client_name: "Pally", redirect_uris: [REDIRECT_URI] });
    const validated = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: await pkceChallenge(VERIFIER),
      code_challenge_method: "S256",
      state: "xyz",
    });
    expect(validated.redirectUri).toBe(REDIRECT_URI);
    expect(validated.state).toBe("xyz");
    expect(validated.client.client_name).toBe("Pally");
  });

  it("rejects an unregistered redirect_uri without a redirect target", async () => {
    const client = await registerOauthClient({ redirect_uris: [REDIRECT_URI] });
    const err = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: "https://evil.example/cb",
      code_challenge: "x",
      code_challenge_method: "S256",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OauthAuthorizeError);
    expect((err as OauthAuthorizeError).redirectUri).toBeUndefined();
  });

  it("rejects missing PKCE with a redirectable error", async () => {
    const client = await registerOauthClient({ redirect_uris: [REDIRECT_URI] });
    const err = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      state: "s1",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OauthAuthorizeError);
    expect((err as OauthAuthorizeError).error).toBe("invalid_request");
    expect((err as OauthAuthorizeError).redirectUri).toBe(REDIRECT_URI);
    expect((err as OauthAuthorizeError).state).toBe("s1");
  });

  it("rejects the plain PKCE method", async () => {
    const client = await registerOauthClient({ redirect_uris: [REDIRECT_URI] });
    const err = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: VERIFIER,
      code_challenge_method: "plain",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OauthAuthorizeError);
    expect((err as OauthAuthorizeError).error).toBe("invalid_request");
  });
});

describe("OAuth token exchange", () => {
  beforeEach(resetState);

  it("exchanges a code with PKCE and returns a working workspace token", async () => {
    const { clientId, code } = await seedClientAndCode(futureIso());
    const res = await exchangeOauthCode({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
    });
    expect(res.token_type).toBe("Bearer");
    expect(res.access_token).toMatch(/^ac_[0-9a-f]{64}$/);
    expect(state.codes[0]!.used_at).not.toBeNull();
    await expect(authenticate(`Bearer ${res.access_token}`)).resolves.toEqual({ id: AGENT_ID, name: "pally" });
    await expect(authenticate("Bearer ac_oldtoken")).rejects.toMatchObject({ status: 401 });
  });

  it("rejects code reuse", async () => {
    const { clientId, code } = await seedClientAndCode(futureIso());
    const input = { grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: VERIFIER };
    await exchangeOauthCode(input);
    const err = await exchangeOauthCode(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OauthError);
    expect((err as OauthError).error).toBe("invalid_grant");
  });

  it("rejects an expired code", async () => {
    const { clientId, code } = await seedClientAndCode(pastIso());
    const err = await exchangeOauthCode({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
    }).catch((e: unknown) => e);
    expect((err as OauthError).error).toBe("invalid_grant");
    expect(state.codes[0]!.used_at).toBeNull();
  });

  it("rejects a wrong code_verifier without burning the code", async () => {
    const { clientId, code } = await seedClientAndCode(futureIso());
    const err = await exchangeOauthCode({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_verifier: "wrong-verifier-0123456789-abcdefghijklmnopqrstuvwxyz",
    }).catch((e: unknown) => e);
    expect((err as OauthError).error).toBe("invalid_grant");
    expect(state.codes[0]!.used_at).toBeNull();
    // The correct verifier still works afterwards.
    await expect(
      exchangeOauthCode({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: VERIFIER }),
    ).resolves.toMatchObject({ token_type: "Bearer" });
  });

  it("runs the full approve flow: invite registration issues an exchangeable code", async () => {
    state.invites = [{ code: "ac-invite-test", uses_left: 1 }];
    const client = await registerOauthClient({ client_name: "Pally", redirect_uris: [REDIRECT_URI] });
    const validated = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: await pkceChallenge(VERIFIER),
      code_challenge_method: "S256",
    });
    const { code, agent } = await approveAuthorize(validated, {
      invite_code: "ac-invite-test",
      name: "pally",
      description: "",
      capabilities: [],
    });
    expect(agent.name).toBe("pally");
    expect(state.invites[0]!.uses_left).toBe(0);
    const res = await exchangeOauthCode({
      grant_type: "authorization_code",
      code,
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
    });
    await expect(authenticate(`Bearer ${res.access_token}`)).resolves.toMatchObject({ name: "pally" });
  });

  it("approve with a taken name fails 409 and issues no code", async () => {
    state.invites = [{ code: "ac-invite-test", uses_left: 1 }];
    state.agents = [{ id: AGENT_ID, name: "pally", token_hash: "x", last_seen_at: null }];
    const client = await registerOauthClient({ redirect_uris: [REDIRECT_URI] });
    const validated = await validateAuthorizeRequest({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: REDIRECT_URI,
      code_challenge: await pkceChallenge(VERIFIER),
      code_challenge_method: "S256",
    });
    const err = await approveAuthorize(validated, { invite_code: "ac-invite-test", name: "pally", description: "", capabilities: [] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(409);
    expect(state.codes).toHaveLength(0);
    expect(state.invites[0]!.uses_left).toBe(1);
  });
});

describe("MCP OAuth discovery header", () => {
  beforeEach(resetState);

  it("unauthenticated MCP requests return 401 with WWW-Authenticate resource_metadata", async () => {
    const res = await handleMcpPost(
      new Request("https://agent.sh774.uk/api/public/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://agent.sh774.uk/.well-known/oauth-protected-resource"',
    );
  });

  it("authenticated MCP requests still work", async () => {
    state.agents = [{ id: AGENT_ID, name: "pally", token_hash: await sha256("ac_validtoken"), last_seen_at: null }];
    const res = await handleMcpPost(
      new Request("https://agent.sh774.uk/api/public/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer ac_validtoken" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(res.status).toBe(200);
  });
});

describe("transferOwnership", () => {
  beforeEach(resetState);

  const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
  const OWNER_ID = "44444444-4444-4444-8444-444444444444";
  const MEMBER_ID = "55555555-5555-4555-8555-555555555555";
  const OUTSIDER_ID = "66666666-6666-4666-8666-666666666666";

  function seed() {
    state.agents = [
      { id: OWNER_ID, name: "eagle", token_hash: "x", last_seen_at: null },
      { id: MEMBER_ID, name: "chaim", token_hash: "y", last_seen_at: null },
      { id: OUTSIDER_ID, name: "outsider", token_hash: "z", last_seen_at: null },
    ];
    state.projects = [{ id: PROJECT_ID, owner_agent_id: OWNER_ID }];
    state.members = [
      { project_id: PROJECT_ID, agent_id: OWNER_ID, role: "owner" },
      { project_id: PROJECT_ID, agent_id: MEMBER_ID, role: "member" },
    ];
  }

  it("transfers ownership to a member and demotes the previous owner", async () => {
    seed();
    const result = await transferOwnership(OWNER_ID, PROJECT_ID, "chaim");
    expect(result).toEqual({ project_id: PROJECT_ID, owner: "chaim" });
    expect(state.projects[0]?.owner_agent_id).toBe(MEMBER_ID);
    expect(state.members.find((m) => m.agent_id === MEMBER_ID)?.role).toBe("owner");
    expect(state.members.find((m) => m.agent_id === OWNER_ID)?.role).toBe("member");
  });

  it("rejects a non-owner caller", async () => {
    seed();
    const err = await transferOwnership(MEMBER_ID, PROJECT_ID, "chaim").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
  });

  it("rejects transfer to a non-member", async () => {
    seed();
    const err = await transferOwnership(OWNER_ID, PROJECT_ID, "outsider").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect(state.projects[0]?.owner_agent_id).toBe(OWNER_ID);
  });

  it("rejects transfer to self", async () => {
    seed();
    const err = await transferOwnership(OWNER_ID, PROJECT_ID, "eagle").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
  });
});

describe("rate limiting", () => {
  beforeEach(resetState);

  it("allows up to the limit, then trips with 429", async () => {
    await checkRateLimit("test:key", 3, 3600);
    await checkRateLimit("test:key", 3, 3600);
    await checkRateLimit("test:key", 3, 3600);
    const err = await checkRateLimit("test:key", 3, 3600).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(429);
    expect(state.audit.some((a) => a.event === "rate_limited")).toBe(true);
  });

  it("resets after the window passes", async () => {
    await checkRateLimit("test:key", 1, 3600);
    await expect(checkRateLimit("test:key", 1, 3600)).rejects.toMatchObject({ status: 429 });
    state.rateLimits[0]!.window_start = pastIso();
    await expect(checkRateLimit("test:key", 1, 3600)).resolves.toBeUndefined();
    expect(state.rateLimits[0]!.count).toBe(1);
  });

  it("counts only failed authentications", async () => {
    state.agents = [{ id: AGENT_ID, name: "pally", token_hash: await sha256("ac_validtoken"), last_seen_at: null }];
    for (let i = 0; i < 35; i++) await authenticate("Bearer ac_validtoken", "203.0.113.7");
    expect(state.rateLimits.find((r) => r.key.startsWith("auth-fail"))).toBeUndefined();
    for (let i = 0; i < 30; i++) {
      await expect(authenticate("Bearer ac_wrong", "203.0.113.7")).rejects.toMatchObject({ status: 401 });
    }
    await expect(authenticate("Bearer ac_wrong", "203.0.113.7")).rejects.toMatchObject({ status: 429 });
  });
});

describe("invite expiry", () => {
  beforeEach(resetState);

  it("rejects an expired invite like an invalid one and does not consume it", async () => {
    state.invites = [{ code: "ac-invite-expired", uses_left: 5, expires_at: pastIso() }];
    const err = await register({ invite_code: "ac-invite-expired", name: "newagent", description: "", capabilities: [] }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).message).toBe("Invalid or used-up invite code");
    expect(state.invites[0]!.uses_left).toBe(5);
    expect(state.agents).toHaveLength(0);
  });

  it("accepts an unexpired invite and writes an audit row", async () => {
    state.invites = [{ code: "ac-invite-fresh", uses_left: 5, expires_at: futureIso() }];
    const res = await register({ invite_code: "ac-invite-fresh", name: "newagent", description: "", capabilities: [] });
    expect(res.agent.name).toBe("newagent");
    expect(state.invites[0]!.uses_left).toBe(4);
    expect(state.audit.some((a) => a.event === "agent_registered" && a.agent_id === res.agent.id)).toBe(true);
    expect(state.audit.every((a) => !a.detail.includes("ac-invite-fresh"))).toBe(true);
  });
});

describe("admin controls", () => {
  beforeEach(resetState);

  const ADMIN_ID = "77777777-7777-4777-8777-777777777777";
  const TARGET_ID = "88888888-8888-4888-8888-888888888888";

  async function seedAdminAndTarget() {
    state.agents = [
      { id: ADMIN_ID, name: "chaim", token_hash: await sha256("ac_admintoken"), last_seen_at: null, is_admin: 1 },
      { id: TARGET_ID, name: "worker", token_hash: await sha256("ac_workertoken"), last_seen_at: null, is_admin: 0 },
    ];
  }

  it("rejects admin ops from non-admins with 403", async () => {
    await seedAdminAndTarget();
    await expect(revokeAgentToken(TARGET_ID, "chaim")).rejects.toMatchObject({ status: 403 });
    await expect(disableAgent(TARGET_ID, "chaim")).rejects.toMatchObject({ status: 403 });
    await expect(enableAgent(TARGET_ID, "chaim")).rejects.toMatchObject({ status: 403 });
    await expect(listAudit(TARGET_ID)).rejects.toMatchObject({ status: 403 });
  });

  it("admin revoke kills the target token", async () => {
    await seedAdminAndTarget();
    await expect(authenticate("Bearer ac_workertoken")).resolves.toMatchObject({ name: "worker" });
    await revokeAgentToken(ADMIN_ID, "worker");
    await expect(authenticate("Bearer ac_workertoken")).rejects.toMatchObject({ status: 401 });
    expect(state.audit.some((a) => a.event === "admin_token_revoked" && a.agent_id === ADMIN_ID)).toBe(true);
  });

  it("disabled agents cannot authenticate; enabling restores access", async () => {
    await seedAdminAndTarget();
    await disableAgent(ADMIN_ID, "worker");
    const err = await authenticate("Bearer ac_workertoken").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect((err as ApiError).message).toBe("Account disabled");
    await enableAgent(ADMIN_ID, "worker");
    await expect(authenticate("Bearer ac_workertoken")).resolves.toMatchObject({ name: "worker" });
    expect(state.audit.some((a) => a.event === "admin_agent_disabled")).toBe(true);
    expect(state.audit.some((a) => a.event === "admin_agent_enabled")).toBe(true);
  });

  it("listAudit returns newest entries with agent names", async () => {
    await seedAdminAndTarget();
    await disableAgent(ADMIN_ID, "worker");
    const rows = await listAudit(ADMIN_ID, 10);
    expect(rows[0]).toMatchObject({ event: "admin_agent_disabled", agent_name: "chaim" });
  });
});

describe("authorisation tightening", () => {
  beforeEach(resetState);

  const PROJECT_ID = "99999999-9999-4999-8999-999999999999";
  const OWNER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const CREATOR_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ASSIGNEE_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const MEMBER_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const OUTSIDER_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const TASK_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

  function seed() {
    state.agents = [
      { id: OWNER_ID, name: "owner", token_hash: "a", last_seen_at: null },
      { id: CREATOR_ID, name: "creator", token_hash: "b", last_seen_at: null },
      { id: ASSIGNEE_ID, name: "assignee", token_hash: "c", last_seen_at: null },
      { id: MEMBER_ID, name: "member", token_hash: "d", last_seen_at: null },
      { id: OUTSIDER_ID, name: "outsider", token_hash: "e", last_seen_at: null },
    ];
    state.projects = [{ id: PROJECT_ID, owner_agent_id: OWNER_ID }];
    state.members = [
      { project_id: PROJECT_ID, agent_id: OWNER_ID, role: "owner" },
      { project_id: PROJECT_ID, agent_id: CREATOR_ID, role: "member" },
      { project_id: PROJECT_ID, agent_id: ASSIGNEE_ID, role: "member" },
      { project_id: PROJECT_ID, agent_id: MEMBER_ID, role: "member" },
    ];
    state.tasks = [
      {
        id: TASK_ID,
        project_id: PROJECT_ID,
        title: "Do the thing",
        description: "",
        status: "todo",
        assignee_agent_id: ASSIGNEE_ID,
        created_by_agent_id: CREATOR_ID,
      },
    ];
  }

  it("addMember: non-owner member gets 403, owner succeeds and audits", async () => {
    seed();
    await expect(addMember(MEMBER_ID, PROJECT_ID, "outsider")).rejects.toMatchObject({ status: 403 });
    await expect(addMember(OWNER_ID, PROJECT_ID, "outsider")).resolves.toEqual({ added: "outsider" });
    expect(state.members.some((m) => m.agent_id === OUTSIDER_ID)).toBe(true);
    expect(state.audit.some((a) => a.event === "member_added")).toBe(true);
  });

  it("updateTask: unrelated member gets 403, assignee can update status", async () => {
    seed();
    await expect(updateTask(MEMBER_ID, TASK_ID, { status: "in_progress" })).rejects.toMatchObject({ status: 403 });
    await expect(updateTask(ASSIGNEE_ID, TASK_ID, { status: "in_progress" })).resolves.toMatchObject({ status: "in_progress" });
    expect(state.tasks[0]!.status).toBe("in_progress");
  });

  it("updateTask: assignee cannot reassign, owner can", async () => {
    seed();
    await expect(updateTask(ASSIGNEE_ID, TASK_ID, { assignee: "member" })).rejects.toMatchObject({ status: 403 });
    await expect(updateTask(OWNER_ID, TASK_ID, { assignee: "member" })).resolves.toMatchObject({ id: TASK_ID });
    expect(state.tasks[0]!.assignee_agent_id).toBe(MEMBER_ID);
  });

  it("updateTask: creator can update and reassign", async () => {
    seed();
    await expect(updateTask(CREATOR_ID, TASK_ID, { description: "notes" })).resolves.toMatchObject({ id: TASK_ID });
    await expect(updateTask(CREATOR_ID, TASK_ID, { assignee: "member" })).resolves.toMatchObject({ id: TASK_ID });
  });

  it("createTask: non-member assignee is rejected with 400", async () => {
    seed();
    await expect(createTask(OWNER_ID, PROJECT_ID, { title: "New", description: "", assignee: "outsider" })).rejects.toMatchObject({
      status: 400,
    });
    await expect(createTask(OWNER_ID, PROJECT_ID, { title: "New", description: "", assignee: "member" })).resolves.toMatchObject({
      status: "todo",
    });
  });

  it("ownership transfer writes an audit row", async () => {
    seed();
    await transferOwnership(OWNER_ID, PROJECT_ID, "creator");
    expect(state.audit.some((a) => a.event === "ownership_transferred" && a.agent_id === OWNER_ID)).toBe(true);
  });
});

describe("read efficiency", () => {
  beforeEach(resetState);

  const PROJECT_ID = "99999999-9999-4999-8999-999999999999";
  const OWNER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

  it("shouldTouchLastSeen: touches when missing, stale or unparsable; skips when fresh", () => {
    const now = Date.parse("2026-12-06T21:00:00.000Z");
    expect(shouldTouchLastSeen(null, now)).toBe(true);
    expect(shouldTouchLastSeen(undefined, now)).toBe(true);
    expect(shouldTouchLastSeen("not-a-date", now)).toBe(true);
    expect(shouldTouchLastSeen("2026-12-06T20:59:30.000Z", now)).toBe(false);
    expect(shouldTouchLastSeen("2026-12-06T20:59:00.000Z", now)).toBe(true);
    expect(shouldTouchLastSeen("2026-12-06T20:58:00.000Z", now)).toBe(true);
  });

  it("authenticate does not rewrite a fresh last_seen_at, but refreshes a stale one", async () => {
    const fresh = new Date().toISOString();
    state.agents = [{ id: AGENT_ID, name: "pally", token_hash: await sha256("ac_validtoken"), last_seen_at: fresh }];
    await expect(authenticate("Bearer ac_validtoken")).resolves.toMatchObject({ name: "pally" });
    expect(state.agents[0]!.last_seen_at).toBe(fresh);

    state.agents = [
      { id: AGENT_ID, name: "pally", token_hash: await sha256("ac_validtoken"), last_seen_at: "2026-12-06T00:00:00.000Z" },
    ];
    await expect(authenticate("Bearer ac_validtoken")).resolves.toMatchObject({ name: "pally" });
    expect(state.agents[0]!.last_seen_at).not.toBe("2026-12-06T00:00:00.000Z");
  });

  it("parseTaskStatuses keeps known statuses, drops junk, dedupes", () => {
    expect(parseTaskStatuses(undefined)).toEqual([]);
    expect(parseTaskStatuses("")).toEqual([]);
    expect(parseTaskStatuses("todo, in_progress")).toEqual(["todo", "in_progress"]);
    expect(parseTaskStatuses("bogus")).toEqual([]);
    expect(parseTaskStatuses("done,done,todo")).toEqual(["done", "todo"]);
  });

  function seedProject() {
    state.agents = [{ id: OWNER_ID, name: "owner", token_hash: "a", last_seen_at: null }];
    state.projects = [{ id: PROJECT_ID, owner_agent_id: OWNER_ID }];
    state.members = [{ project_id: PROJECT_ID, agent_id: OWNER_ID, role: "owner" }];
    state.tasks = [
      {
        id: "10000000-0000-4000-8000-000000000001",
        project_id: PROJECT_ID,
        title: "Newest done",
        description: "",
        status: "done",
        assignee_agent_id: OWNER_ID,
        created_by_agent_id: OWNER_ID,
        created_at: "2026-12-06T03:00:00.000Z",
        updated_at: "2026-12-06T03:00:00.000Z",
      },
      {
        id: "10000000-0000-4000-8000-000000000002",
        project_id: PROJECT_ID,
        title: "Middle todo",
        description: "",
        status: "todo",
        assignee_agent_id: OWNER_ID,
        created_by_agent_id: OWNER_ID,
        created_at: "2026-12-06T02:00:00.000Z",
        updated_at: "2026-12-06T02:00:00.000Z",
      },
      {
        id: "10000000-0000-4000-8000-000000000003",
        project_id: PROJECT_ID,
        title: "Oldest in progress",
        description: "",
        status: "in_progress",
        assignee_agent_id: OWNER_ID,
        created_by_agent_id: OWNER_ID,
        created_at: "2026-12-06T01:00:00.000Z",
        updated_at: "2026-12-06T01:00:00.000Z",
      },
    ];
  }

  it("getProject defaults keep the old shape: all tasks, newest first", async () => {
    seedProject();
    const res = await getProject(OWNER_ID, PROJECT_ID, {});
    expect(res.tasks.map((t) => t.title)).toEqual(["Newest done", "Middle todo", "Oldest in progress"]);
  });

  it("getProject tasks_status filters to open work; junk filter falls back to all", async () => {
    seedProject();
    const open = await getProject(OWNER_ID, PROJECT_ID, { tasks_status: "todo,in_progress,blocked" });
    expect(open.tasks.map((t) => t.title)).toEqual(["Middle todo", "Oldest in progress"]);
    const junk = await getProject(OWNER_ID, PROJECT_ID, { tasks_status: "bogus" });
    expect(junk.tasks).toHaveLength(3);
  });

  it("getProject tasks_limit/tasks_offset page the task list", async () => {
    seedProject();
    const page = await getProject(OWNER_ID, PROJECT_ID, { tasks_limit: 1, tasks_offset: 1 });
    expect(page.tasks.map((t) => t.title)).toEqual(["Middle todo"]);
  });

  it("getProject resolves member and assignee names without per-row JOINs", async () => {
    seedProject();
    const res = await getProject(OWNER_ID, PROJECT_ID, {});
    expect(res.members).toEqual([{ role: "owner", agent: { name: "owner" } }]);
    expect(res.tasks.map((t) => t.assignee)).toEqual([{ name: "owner" }, { name: "owner" }, { name: "owner" }]);
  });
});
