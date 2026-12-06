import { beforeEach, describe, expect, it, vi } from "vitest";

import type { D1Database } from "@/lib/db";

// In-memory D1 fake covering just the statements claimToken/authenticate use.
type AgentRow = { id: string; name: string; token_hash: string; last_seen_at: string | null };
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
  invites: { code: string; uses_left: number }[];
  members: { project_id: string; agent_id: string; role: string }[];
  projects: { id: string; owner_agent_id: string }[];
} = { agents: [], claims: [], clients: [], codes: [], invites: [], members: [], projects: [] };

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
            return (row ? { id: row.id, name: row.name } : null) as T | null;
          }
          if (sql.includes("FROM agents WHERE id")) {
            const row = state.agents.find((a) => a.id === binds[0]);
            return (row ? { id: row.id, name: row.name } : null) as T | null;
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
          if (sql.includes("UPDATE invite_codes SET uses_left = uses_left - 1")) {
            const row = state.invites.find((i) => i.code === binds[0]);
            if (!row || row.uses_left <= 0) return { meta: { changes: 0 } };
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
  approveAuthorize,
  authenticate,
  authorizationServerMetadata,
  claimToken,
  exchangeOauthCode,
  protectedResourceMetadata,
  registerOauthClient,
  sha256,
  transferOwnership,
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
