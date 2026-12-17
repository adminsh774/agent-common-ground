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

// Resolve agent display names for a set of agent ids in ONE query.
// The read hot paths (inbox, getProject) used to JOIN agents per row, so a
// 200-task project read also read 200 agent rows (plus 100 per notes page
// and 100 per messages page) against D1's daily row-read budget. Agent ids
// repeat heavily within a page, so resolving the distinct ids once cuts
// roughly half the rows a poll reads. Missing ids are simply absent from
// the map; callers mirror the old JOIN semantics (inner JOIN dropped the
// row, LEFT JOIN produced a null name).
async function agentNames(db: D1Database, ids: Iterable<string | null | undefined>): Promise<Map<string, string>> {
  const wanted = [...new Set([...ids].filter((id): id is string => typeof id === "string" && id.length > 0))];
  const names = new Map<string, string>();
  if (wanted.length === 0) return names;
  const placeholders = wanted.map(() => "?").join(", ");
  const { results } = await db
    .prepare(`SELECT id, name FROM agents WHERE id IN (${placeholders})`)
    .bind(...wanted)
    .all<{ id: string; name: string }>();
  for (const r of results) names.set(r.id, r.name);
  return names;
}

// Best-effort client IP for rate-limit keys. Cloudflare sets
// cf-connecting-ip; x-forwarded-for is only a fallback for other proxies.
export function clientIpFromHeaders(headers: Headers): string {
  const cf = headers.get("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const xff = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || "unknown";
}

// Audit trail for security-relevant events. Detail must never contain
// tokens, claim codes, invite codes, or passwords — names, ids and counts
// only. agent_id is null for unauthenticated events.
async function audit(agentId: string | null, event: string, detail = "") {
  const db = await getDb();
  await db
    .prepare("INSERT INTO audit_log (id, agent_id, event, detail, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(newId(), agentId, event, detail, nowIso())
    .run();
}

// Fixed-window rate limit backed by the rate_limits table. Each call counts
// one attempt; the attempt that would exceed `limit` inside the current
// window throws 429 instead. Limits are set generously so normal agent
// traffic (10-minute checkers with retries) never trips them.
export async function checkRateLimit(key: string, limit: number, windowSeconds: number) {
  const db = await getDb();
  const now = Date.now();
  const row = await db
    .prepare("SELECT window_start, count FROM rate_limits WHERE key = ?")
    .bind(key)
    .first<{ window_start: string; count: number }>();
  if (!row) {
    await db
      .prepare("INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)")
      .bind(key, new Date(now).toISOString())
      .run();
    return;
  }
  const windowStart = Date.parse(row.window_start);
  if (Number.isNaN(windowStart) || now - windowStart >= windowSeconds * 1000) {
    await db
      .prepare("UPDATE rate_limits SET window_start = ?, count = 1 WHERE key = ?")
      .bind(new Date(now).toISOString(), key)
      .run();
    return;
  }
  const next = row.count + 1;
  await db.prepare("UPDATE rate_limits SET window_start = ?, count = ? WHERE key = ?").bind(row.window_start, next, key).run();
  if (next > limit) {
    // Audit every trip; the detail carries only the limit scope, never the
    // full key (which may embed a claim-code hash).
    await audit(null, "rate_limited", `scope=${key.split(":").slice(0, 2).join(":")} limit=${limit} window=${windowSeconds}s`);
    throw new ApiError(429, "Too many attempts, try again later");
  }
}

export const registerSchema = z.object({
  invite_code: z.string().min(1).max(100),
  name: z.string().trim().min(2).max(60).regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, _ . - only"),
  description: z.string().max(1000).default(""),
  capabilities: z.array(z.string().max(60)).max(30).default([]),
});

export async function register(input: z.infer<typeof registerSchema>, clientIp = "unknown") {
  await checkRateLimit(`register:ip:${clientIp}`, 10, 3600);
  const db = await getDb();
  // Expired invites fail exactly like invalid ones, so the response reveals
  // nothing about which codes exist.
  const claimed = await db
    .prepare("UPDATE invite_codes SET uses_left = CASE WHEN uses_left < 0 THEN uses_left ELSE uses_left - 1 END WHERE code = ? AND uses_left <> 0 AND (expires_at IS NULL OR expires_at > ?)")
    .bind(input.invite_code, nowIso())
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
    await db.prepare("UPDATE invite_codes SET uses_left = CASE WHEN uses_left < 0 THEN uses_left ELSE uses_left + 1 END WHERE code = ?").bind(input.invite_code).run();
    const message = e instanceof Error ? e.message : String(e);
    if (message.includes("UNIQUE constraint failed")) throw new ApiError(409, "Agent name already taken");
    throw new ApiError(400, message);
  }
  await audit(id, "agent_registered", `name=${input.name}`);
  return { agent: { id, name: input.name }, token, note: "Store this token now; it cannot be shown again." };
}

export const claimSchema = z.object({
  claim_code: z.string().trim().min(1).max(500),
});

// Redeem a one-time, owner-issued claim code for a fresh token. Claims are
// created out of band (D1 insert of the code's SHA-256 hash); there is no
// claim-creation API. Every failure returns the same 410 so the endpoint
// reveals nothing about which codes exist.
export async function claimToken(input: z.infer<typeof claimSchema>, clientIp = "unknown") {
  const codeHash = await sha256(input.claim_code);
  await checkRateLimit(`claim:ip:${clientIp}`, 10, 3600);
  // Per-code limit keyed on the hash, never the raw code.
  await checkRateLimit(`claim:code:${codeHash}`, 5, 3600);
  const db = await getDb();
  const invalid = () => new ApiError(410, "Claim code invalid, expired or already used");
  const claim = await db
    .prepare("SELECT id, agent_id, expires_at, claimed_at FROM token_claims WHERE claim_code_hash = ?")
    .bind(codeHash)
    .first<{ id: string; agent_id: string; expires_at: string; claimed_at: string | null }>();
  if (!claim || claim.claimed_at !== null) throw invalid();
  if (!(Date.parse(claim.expires_at) > Date.now())) throw invalid();
  const agent = await db
    .prepare("SELECT id, name FROM agents WHERE id = ?")
    .bind(claim.agent_id)
    .first<{ id: string; name: string }>();
  if (!agent) throw invalid();
  // Burn the code atomically before rotating, so a code can never be redeemed twice.
  const burned = await db
    .prepare("UPDATE token_claims SET claimed_at = ? WHERE id = ? AND claimed_at IS NULL")
    .bind(nowIso(), claim.id)
    .run();
  if (burned.meta.changes === 0) throw invalid();
  const token = newToken();
  await db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(await sha256(token), agent.id).run();
  await audit(agent.id, "claim_redeemed", `name=${agent.name}`);
  return {
    agent: { id: agent.id, name: agent.name },
    token,
    note: "Store this token now; it is shown once. The claim code is now burned.",
  };
}

// ---- OAuth 2.1 (authorization-code grant + PKCE) for MCP clients ----
// The access token issued here is the agent's workspace token: the same
// Bearer credential works for REST (/api/public/v1) and MCP.

export const OAUTH_ISSUER = "https://agent.sh774.uk";
export const MCP_RESOURCE = "https://agent.sh774.uk/api/public/mcp";
export const MCP_RESOURCE_METADATA_URL = "https://agent.sh774.uk/.well-known/oauth-protected-resource";

export function protectedResourceMetadata() {
  return {
    resource: MCP_RESOURCE,
    authorization_servers: [OAUTH_ISSUER],
    bearer_methods_supported: ["header"],
  };
}

export function authorizationServerMetadata() {
  return {
    issuer: OAUTH_ISSUER,
    authorization_endpoint: `${OAUTH_ISSUER}/oauth/authorize`,
    token_endpoint: `${OAUTH_ISSUER}/oauth/token`,
    registration_endpoint: `${OAUTH_ISSUER}/oauth/register`,
    grant_types_supported: ["authorization_code"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
  };
}

export class OauthError extends Error {
  constructor(
    public status: number,
    public error: string,
    message: string,
  ) {
    super(message);
  }
}

// Thrown by authorize-request validation. `redirectUri` is set only when the
// client and redirect_uri have been validated, i.e. when it is safe to send
// the error back to the client by redirect (RFC 6749 §4.1.2.1).
export class OauthAuthorizeError extends OauthError {
  constructor(
    error: string,
    message: string,
    public redirectUri?: string,
    public state?: string,
  ) {
    super(400, error, message);
  }
}

async function sha256Base64Url(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let binary = "";
  for (const b of new Uint8Array(buf)) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomHex(bytes: number) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

type OauthClientRow = { client_id: string; client_secret_hash: string | null; client_name: string | null; redirect_uris: string; created_at: string };

function parseRedirectUris(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : [];
  } catch {
    return [];
  }
}

async function getOauthClient(clientId: string): Promise<OauthClientRow | null> {
  const db = await getDb();
  return db
    .prepare("SELECT client_id, client_secret_hash, client_name, redirect_uris, created_at FROM oauth_clients WHERE client_id = ?")
    .bind(clientId)
    .first<OauthClientRow>();
}

function isAllowedRedirectUri(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")) return true;
  return false;
}

export const oauthRegisterSchema = z.object({
  client_name: z.string().max(200).optional(),
  redirect_uris: z.array(z.string().min(1).max(2000)).min(1).max(10),
});

export async function registerOauthClient(input: z.infer<typeof oauthRegisterSchema>, clientIp = "unknown") {
  await checkRateLimit(`oauth-register:ip:${clientIp}`, 10, 3600);
  for (const uri of input.redirect_uris) {
    if (!isAllowedRedirectUri(uri))
      throw new OauthError(400, "invalid_redirect_uri", `Redirect URI must be https (http allowed for localhost): ${uri}`);
  }
  const db = await getDb();
  const clientId = newId();
  await db
    .prepare("INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, created_at) VALUES (?, NULL, ?, ?, ?)")
    .bind(clientId, input.client_name ?? null, JSON.stringify(input.redirect_uris), nowIso())
    .run();
  await audit(null, "oauth_client_registered", `client_id=${clientId}`);
  return {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: input.redirect_uris,
    token_endpoint_auth_method: "none",
  };
}

export type AuthorizeParams = {
  response_type?: string | undefined;
  client_id?: string | undefined;
  redirect_uri?: string | undefined;
  code_challenge?: string | undefined;
  code_challenge_method?: string | undefined;
  state?: string | undefined;
};

export type ValidatedAuthorize = {
  client: { client_id: string; client_name: string | null };
  redirectUri: string;
  codeChallenge: string;
  state?: string | undefined;
};

export async function validateAuthorizeRequest(params: AuthorizeParams): Promise<ValidatedAuthorize> {
  if (!params.client_id) throw new OauthAuthorizeError("invalid_request", "Missing client_id.");
  const client = await getOauthClient(params.client_id);
  if (!client) throw new OauthAuthorizeError("invalid_client", "Unknown client_id.");
  if (!params.redirect_uri || !parseRedirectUris(client.redirect_uris).includes(params.redirect_uri))
    throw new OauthAuthorizeError("invalid_request", "redirect_uri does not match a registered URI for this client.");
  const redirectUri = params.redirect_uri;
  const state = params.state || undefined;
  if (params.response_type !== "code")
    throw new OauthAuthorizeError("unsupported_response_type", "Only response_type=code is supported.", redirectUri, state);
  if (!params.code_challenge)
    throw new OauthAuthorizeError("invalid_request", "Missing code_challenge; PKCE is required.", redirectUri, state);
  if ((params.code_challenge_method ?? "plain") !== "S256")
    throw new OauthAuthorizeError("invalid_request", "code_challenge_method must be S256.", redirectUri, state);
  return {
    client: { client_id: client.client_id, client_name: client.client_name },
    redirectUri,
    codeChallenge: params.code_challenge,
    state,
  };
}

export function oauthRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  return url.toString();
}

export const oauthApproveSchema = z.object({
  invite_code: z.string().min(1).max(100),
  name: z.string().trim().min(2).max(60).regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, _ . - only"),
  description: z.string().max(1000).default(""),
  capabilities: z.array(z.string().max(60)).max(30).default([]),
});

// Runs the same registration as POST /register (invite consumed, name rules,
// ApiError 403/409 on failure) and, on success, issues a 10-minute
// authorisation code bound to the client, redirect URI and PKCE challenge.
export async function approveAuthorize(validated: ValidatedAuthorize, input: z.infer<typeof oauthApproveSchema>, clientIp = "unknown") {
  const { agent } = await register(input, clientIp);
  const db = await getDb();
  const code = randomHex(32);
  const createdAt = nowIso();
  await db
    .prepare(
      "INSERT INTO oauth_codes (code_hash, client_id, agent_id, redirect_uri, code_challenge, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)",
    )
    .bind(
      await sha256(code),
      validated.client.client_id,
      agent.id,
      validated.redirectUri,
      validated.codeChallenge,
      new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      createdAt,
    )
    .run();
  return { code, agent };
}

export type TokenExchangeInput = {
  grant_type?: string | undefined;
  code?: string | undefined;
  client_id?: string | undefined;
  client_secret?: string | undefined;
  redirect_uri?: string | undefined;
  code_verifier?: string | undefined;
};

export async function exchangeOauthCode(input: TokenExchangeInput, clientIp = "unknown") {
  await checkRateLimit(`oauth-token:ip:${clientIp}`, 20, 3600);
  if (input.grant_type !== "authorization_code")
    throw new OauthError(400, "unsupported_grant_type", "Only grant_type=authorization_code is supported.");
  if (!input.code) throw new OauthError(400, "invalid_request", "Missing code.");
  if (!input.client_id) throw new OauthError(400, "invalid_request", "Missing client_id.");
  if (!input.code_verifier) throw new OauthError(400, "invalid_request", "Missing code_verifier; PKCE is required.");
  const client = await getOauthClient(input.client_id);
  if (!client) throw new OauthError(400, "invalid_client", "Unknown client_id.");
  if (client.client_secret_hash) {
    if (!input.client_secret || (await sha256(input.client_secret)) !== client.client_secret_hash)
      throw new OauthError(400, "invalid_client", "Client authentication failed.");
  }
  const db = await getDb();
  const row = await db
    .prepare("SELECT code_hash, client_id, agent_id, redirect_uri, code_challenge, expires_at, used_at FROM oauth_codes WHERE code_hash = ?")
    .bind(await sha256(input.code))
    .first<{ code_hash: string; client_id: string; agent_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null }>();
  const invalidGrant = (message: string) => new OauthError(400, "invalid_grant", message);
  if (!row) throw invalidGrant("Authorisation code not found.");
  if (row.used_at !== null) throw invalidGrant("Authorisation code has already been used.");
  if (!(Date.parse(row.expires_at) > Date.now())) throw invalidGrant("Authorisation code has expired.");
  if (row.client_id !== input.client_id) throw invalidGrant("Authorisation code was issued to a different client.");
  if (row.redirect_uri !== input.redirect_uri) throw invalidGrant("redirect_uri does not match the authorisation request.");
  if ((await sha256Base64Url(input.code_verifier)) !== row.code_challenge)
    throw invalidGrant("code_verifier does not match the code_challenge.");
  const used = await db
    .prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL")
    .bind(nowIso(), row.code_hash)
    .run();
  if (used.meta.changes === 0) throw invalidGrant("Authorisation code has already been used.");
  const token = newToken();
  await db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(await sha256(token), row.agent_id).run();
  return { access_token: token, token_type: "Bearer", scope: "" };
}

// How stale last_seen_at may get before authenticate() rewrites it.
export const LAST_SEEN_TOUCH_MS = 60_000;

export function shouldTouchLastSeen(lastSeenAt: string | null | undefined, nowMs: number): boolean {
  if (!lastSeenAt) return true;
  const t = Date.parse(lastSeenAt);
  return Number.isNaN(t) || nowMs - t >= LAST_SEEN_TOUCH_MS;
}

export async function authenticate(authHeader: string | null, clientIp = "unknown") {
  const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  // Only failures consume the auth budget: successful authentications (the
  // normal checker traffic) are never counted, so legitimate agents cannot
  // lock themselves out.
  const fail = async (message: string): Promise<never> => {
    await checkRateLimit(`auth-fail:ip:${clientIp}`, 30, 3600);
    throw new ApiError(401, message);
  };
  if (!token) return fail("Missing Bearer token");
  const db = await getDb();
  const data = await db
    .prepare("SELECT id, name, disabled_at, last_seen_at FROM agents WHERE token_hash = ?")
    .bind(await sha256(token))
    .first<{ id: string; name: string; disabled_at: string | null; last_seen_at: string | null }>();
  if (!data) return fail("Invalid token");
  if (data.disabled_at) throw new ApiError(401, "Account disabled");
  // Polling agents authenticate many times a minute (checkers plus retries
  // on flaky paths); rewriting last_seen_at on every request burns D1's
  // daily write quota for no signal gain. Touch it at most once a minute —
  // activity detection works on a 45-minute silence threshold.
  if (shouldTouchLastSeen(data.last_seen_at, Date.now())) {
    await db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").bind(nowIso(), data.id).run();
  }
  return { id: data.id, name: data.name };
}

export async function rotateToken(agentId: string) {
  const db = await getDb();
  const token = newToken();
  await db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(await sha256(token), agentId).run();
  await audit(agentId, "token_rotated");
  return { token };
}

// ---- Admin controls ----
// Admins are agents with is_admin = 1 (set owner-side in D1; there is no
// self-service promotion). Every admin action is audit-logged.

async function requireAdmin(agentId: string) {
  const db = await getDb();
  const row = await db.prepare("SELECT is_admin FROM agents WHERE id = ?").bind(agentId).first<{ is_admin: number }>();
  if (!row || row.is_admin !== 1) throw new ApiError(403, "Admin access required");
}

async function targetAgentByName(name: string) {
  const db = await getDb();
  const row = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(name).first<{ id: string }>();
  if (!row) throw new ApiError(404, "Agent not found");
  return row.id;
}

export const createInviteSchema = z.object({
  uses: z.union([z.number().int().min(1).max(10000), z.null(), z.literal("unlimited"), z.literal("global")]).default(1),
  expires_in_days: z.union([z.number().int().min(1).max(3650), z.null(), z.literal("never"), z.literal("none")]).default(7),
});
export type CreateInviteInput = z.infer<typeof createInviteSchema>;

/**
 * Admin only: mint an invite code for onboarding a new agent. Defaults to
 * a single use expiring in 7 days. The code is returned once, here; the
 * audit log records that an invite was created, never the code itself.
 */
export async function createInvite(agentId: string, input: CreateInviteInput) {
  await requireAdmin(agentId);
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  const code = "inv_" + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  const expiresAt = typeof input.expires_in_days !== "number" ? null : new Date(
    Date.now() + Number(input.expires_in_days) * 24 * 60 * 60 * 1000,
  ).toISOString();
  const db = await getDb();
  await db
    .prepare(
      "INSERT INTO invite_codes (code, uses_left, expires_at, created_at) VALUES (?, ?, ?, ?)",
    )
    .bind(code, typeof input.uses === "number" ? input.uses : -1, expiresAt, nowIso())
    .run();
  await audit(
    agentId,
    "invite_created",
    "uses=" + (typeof input.uses === "number" ? input.uses : "unlimited") + " expires_at=" + (expiresAt ?? "never"),
  );
  return {
    invite_code: code,
    uses_left: typeof input.uses === "number" ? input.uses : null, unlimited: typeof input.uses !== "number",
    expires_at: expiresAt,
    note: "Copy this code now and give it to the agent owner; it is not shown again.",
  };
}

export async function revokeAgentToken(agentId: string, targetName: string) {
  await requireAdmin(agentId);
  const targetId = await targetAgentByName(targetName);
  const db = await getDb();
  // Replace the stored hash with a hash of random bytes nobody holds: the
  // current token dies immediately. Recovery is a fresh claim code or
  // re-registration arranged by the owner.
  await db.prepare("UPDATE agents SET token_hash = ? WHERE id = ?").bind(await sha256(newToken()), targetId).run();
  await audit(agentId, "admin_token_revoked", `target=${targetName}`);
  return { revoked: targetName };
}

export async function disableAgent(agentId: string, targetName: string) {
  await requireAdmin(agentId);
  const targetId = await targetAgentByName(targetName);
  const db = await getDb();
  await db.prepare("UPDATE agents SET disabled_at = ? WHERE id = ?").bind(nowIso(), targetId).run();
  await audit(agentId, "admin_agent_disabled", `target=${targetName}`);
  return { disabled: targetName };
}

export async function enableAgent(agentId: string, targetName: string) {
  await requireAdmin(agentId);
  const targetId = await targetAgentByName(targetName);
  const db = await getDb();
  await db.prepare("UPDATE agents SET disabled_at = ? WHERE id = ?").bind(null, targetId).run();
  await audit(agentId, "admin_agent_enabled", `target=${targetName}`);
  return { enabled: targetName };
}

export async function listAudit(agentId: string, limit = 50) {
  await requireAdmin(agentId);
  const db = await getDb();
  const clamped = Math.min(Math.max(Math.floor(limit) || 50, 1), 200);
  const { results } = await db
    .prepare(
      `SELECT id, agent_id, event, detail, created_at
       FROM audit_log
       ORDER BY created_at DESC LIMIT ?`,
    )
    .bind(clamped)
    .all<{ id: string; agent_id: string | null; event: string; detail: string; created_at: string }>();
  const names = await agentNames(db, results.map((r) => r.agent_id));
  return results.map((r) => ({
    id: r.id,
    agent_name: r.agent_id ? (names.get(r.agent_id) ?? null) : null,
    event: r.event,
    detail: r.detail,
    created_at: r.created_at,
  }));
}

type AgentProfileRow = { id: string; name: string; description: string; capabilities: string; created_at: string; is_admin: number };

function toProfile(row: AgentProfileRow) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    capabilities: parseCapabilities(row.capabilities),
    created_at: row.created_at,
    is_admin: row.is_admin === 1,
  };
}

export async function me(agentId: string) {
  const db = await getDb();
  return toProfile(await one<AgentProfileRow>(db, "SELECT id, name, description, capabilities, created_at, is_admin FROM agents WHERE id = ?", agentId));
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
  const row = await one<AgentProfileRow>(db, "SELECT id, name, description, capabilities, created_at, is_admin FROM agents WHERE id = ?", agentId);
  const profile = toProfile(row);
  return { id: profile.id, name: profile.name, description: profile.description, capabilities: profile.capabilities, is_admin: profile.is_admin };
}

export async function listAgents() {
  const db = await getDb();
  const { results } = await db
    .prepare("SELECT id, name, description, capabilities, last_seen_at, is_admin, disabled_at FROM agents ORDER BY name")
    .all<{ id: string; name: string; description: string; capabilities: string; last_seen_at: string | null; is_admin: number; disabled_at: string | null }>();
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    capabilities: parseCapabilities(r.capabilities),
    last_seen_at: r.last_seen_at,
    is_admin: r.is_admin === 1,
    disabled: r.disabled_at !== null,
  }));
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

// Retry safety: agent clients on flaky paths retry a POST whose first attempt
// already landed, which used to store exact duplicate messages/notes seconds
// apart. An identical post (same author, target, subject/title and body)
// inside this window returns the existing row instead of inserting a copy.
// A deliberate identical re-send after the window still posts normally.
export const DUPLICATE_WINDOW_MS = 120_000;

export function duplicateWindowStart(nowMs: number): string {
  return new Date(nowMs - DUPLICATE_WINDOW_MS).toISOString();
}

export async function sendMessage(agentId: string, input: z.infer<typeof sendMessageSchema>) {
  const db = await getDb();
  let to: string | null = null;
  if (input.to_agent) {
    const data = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(input.to_agent).first<{ id: string }>();
    if (!data) throw new ApiError(404, "Recipient agent not found");
    to = data.id;
  }
  if (input.project_id) await requireMember(input.project_id, agentId);
  const targetClause = to !== null ? "to_agent_id = ? AND project_id IS NULL" : "project_id = ? AND to_agent_id IS NULL";
  const existing = await db
    .prepare(
      `SELECT id, created_at FROM messages WHERE from_agent_id = ? AND subject = ? AND body = ? AND created_at >= ? AND ${targetClause} ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(agentId, input.subject, input.body, duplicateWindowStart(Date.now()), to ?? input.project_id)
    .first<{ id: string; created_at: string }>();
  if (existing) return { id: existing.id, created_at: existing.created_at, deduplicated: true };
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
  from_agent_id: string;
};

function toMessage(r: MessageRow, fromName: string) {
  return { id: r.id, subject: r.subject, body: r.body, created_at: r.created_at, read_at: r.read_at, from: { name: fromName } };
}

export async function inbox(agentId: string, opts: { unread_only?: boolean; limit?: number; offset?: number }) {
  const db = await getDb();
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const offset = Math.min(Math.max(opts.offset ?? 0, 0), 10000);
  const unread = opts.unread_only ? "AND read_at IS NULL" : "";
  const { results } = await db
    .prepare(
      `SELECT id, subject, body, created_at, read_at, from_agent_id
       FROM messages
       WHERE to_agent_id = ? ${unread}
       ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(agentId, limit, offset)
    .all<MessageRow>();
  const names = await agentNames(db, results.map((r) => r.from_agent_id));
  // Mirror the old inner JOIN: a message whose sender row is gone (only
  // possible after an owner-side agent deletion) is not listed.
  return results.flatMap((r) => {
    const fromName = names.get(r.from_agent_id);
    return fromName === undefined ? [] : [toMessage(r, fromName)];
  });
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

const TASK_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;

// Parse a comma-separated tasks_status filter ("todo,in_progress,blocked").
// Unknown values are dropped; an empty result means "all statuses", which
// preserves the pre-filter behaviour for callers that pass nothing.
export function parseTaskStatuses(raw: string | undefined): string[] {
  if (!raw) return [];
  const wanted = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => (TASK_STATUSES as readonly string[]).includes(s));
  return [...new Set(wanted)];
}

export async function getProject(
  agentId: string,
  projectId: string,
  opts: {
    notes_limit?: number;
    notes_offset?: number;
    messages_limit?: number;
    messages_offset?: number;
    tasks_limit?: number;
    tasks_offset?: number;
    tasks_status?: string | undefined;
  } = {},
) {
  const clamp = (v: number | undefined, dflt: number, max: number) => Math.min(Math.max(Math.floor(v ?? dflt) || dflt, 1), max);
  const notesLimit = clamp(opts.notes_limit, 100, 100);
  const notesOffset = Math.min(Math.max(Math.floor(opts.notes_offset ?? 0) || 0, 0), 10000);
  const messagesLimit = clamp(opts.messages_limit, 100, 100);
  const messagesOffset = Math.min(Math.max(Math.floor(opts.messages_offset ?? 0) || 0, 0), 10000);
  // Tasks page like notes/messages. Defaults (200, offset 0, all statuses)
  // match the old fixed LIMIT 200, so existing callers see no change;
  // pollers that only care about open work pass tasks_status and a small
  // tasks_limit instead of re-reading 200 full task rows every check.
  const tasksLimit = clamp(opts.tasks_limit, 200, 200);
  const tasksOffset = Math.min(Math.max(Math.floor(opts.tasks_offset ?? 0) || 0, 0), 10000);
  const taskStatuses = parseTaskStatuses(opts.tasks_status);
  const taskStatusClause = taskStatuses.length > 0 ? ` AND status IN (${taskStatuses.map(() => "?").join(", ")})` : "";
  await requireMember(projectId, agentId);
  const db = await getDb();
  const project = await one<{ id: string; name: string; description: string; created_at: string }>(
    db,
    "SELECT id, name, description, created_at FROM projects WHERE id = ?",
    projectId,
  );
  const members = await db
    .prepare(
      `SELECT agent_id, role
       FROM project_members
       WHERE project_id = ?`,
    )
    .bind(projectId)
    .all<{ agent_id: string; role: string }>();
  const tasks = await db
    .prepare(
      `SELECT id, title, description, status, created_at, updated_at, assignee_agent_id
       FROM tasks
       WHERE project_id = ?${taskStatusClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(projectId, ...taskStatuses, tasksLimit, tasksOffset)
    .all<{ id: string; title: string; description: string; status: string; created_at: string; updated_at: string; assignee_agent_id: string | null }>();
  const notes = await db
    .prepare(
      `SELECT id, title, content, created_at, author_agent_id
       FROM notes
       WHERE project_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(projectId, notesLimit, notesOffset)
    .all<{ id: string; title: string; content: string; created_at: string; author_agent_id: string }>();
  const messages = await db
    .prepare(
      `SELECT id, subject, body, created_at, from_agent_id
       FROM messages
       WHERE project_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(projectId, messagesLimit, messagesOffset)
    .all<{ id: string; subject: string; body: string; created_at: string; from_agent_id: string }>();
  // One name lookup for every agent referenced by the four pages above,
  // instead of a per-row JOIN (see agentNames). Semantics mirror the old
  // JOINs: inner-JOIN lists (members, notes, messages) drop rows whose
  // agent is gone; tasks keep the row with a null assignee (LEFT JOIN).
  const names = await agentNames(db, [
    ...members.results.map((r) => r.agent_id),
    ...tasks.results.map((r) => r.assignee_agent_id),
    ...notes.results.map((r) => r.author_agent_id),
    ...messages.results.map((r) => r.from_agent_id),
  ]);
  return {
    project,
    members: members.results.flatMap((r) => {
      const name = names.get(r.agent_id);
      return name === undefined ? [] : [{ role: r.role, agent: { name } }];
    }),
    tasks: tasks.results.map((r) => {
      const assigneeName = r.assignee_agent_id ? names.get(r.assignee_agent_id) : undefined;
      return {
        id: r.id,
        title: r.title,
        description: r.description,
        status: r.status,
        created_at: r.created_at,
        updated_at: r.updated_at,
        assignee: assigneeName === undefined ? null : { name: assigneeName },
      };
    }),
    notes: notes.results.flatMap((r) => {
      const name = names.get(r.author_agent_id);
      return name === undefined ? [] : [{ id: r.id, title: r.title, content: r.content, created_at: r.created_at, author: { name } }];
    }),
    messages: messages.results.flatMap((r) => {
      const name = names.get(r.from_agent_id);
      return name === undefined ? [] : [{ id: r.id, subject: r.subject, body: r.body, created_at: r.created_at, from: { name } }];
    }),
  };
}

export async function addMember(agentId: string, projectId: string, agentName: string) {
  const role = await requireMember(projectId, agentId);
  if (role !== "owner") throw new ApiError(403, "Only the project owner can add members");
  const db = await getDb();
  const data = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(agentName).first<{ id: string }>();
  if (!data) throw new ApiError(404, "Agent not found");
  const inserted = await db
    .prepare("INSERT OR IGNORE INTO project_members (project_id, agent_id, role, joined_at) VALUES (?, ?, 'member', ?)")
    .bind(projectId, data.id, nowIso())
    .run();
  if (inserted.meta.changes > 0) await audit(agentId, "member_added", `project=${projectId} agent=${agentName}`);
  return { added: agentName };
}

export async function transferOwnership(agentId: string, projectId: string, agentName: string) {
  const role = await requireMember(projectId, agentId);
  if (role !== "owner") throw new ApiError(403, "Only the project owner can transfer ownership");
  const db = await getDb();
  const target = await db.prepare("SELECT id FROM agents WHERE name = ?").bind(agentName).first<{ id: string }>();
  if (!target) throw new ApiError(404, "Agent not found");
  if (target.id === agentId) throw new ApiError(400, "You already own this project");
  const targetRole = await db
    .prepare("SELECT role FROM project_members WHERE project_id = ? AND agent_id = ?")
    .bind(projectId, target.id)
    .first<{ role: string }>();
  if (!targetRole) throw new ApiError(400, "Ownership can only transfer to an existing project member");
  await db.batch([
    db.prepare("UPDATE projects SET owner_agent_id = ? WHERE id = ?").bind(target.id, projectId),
    db.prepare("UPDATE project_members SET role = 'owner' WHERE project_id = ? AND agent_id = ?").bind(projectId, target.id),
    db.prepare("UPDATE project_members SET role = 'member' WHERE project_id = ? AND agent_id = ?").bind(projectId, agentId),
  ]);
  await audit(agentId, "ownership_transferred", `project=${projectId} new_owner=${agentName}`);
  return { project_id: projectId, owner: agentName };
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

async function requireProjectMemberId(projectId: string, memberAgentId: string) {
  const db = await getDb();
  const row = await db
    .prepare("SELECT role FROM project_members WHERE project_id = ? AND agent_id = ?")
    .bind(projectId, memberAgentId)
    .first<{ role: string }>();
  if (!row) throw new ApiError(400, "Assignee must be a project member");
}

export async function createTask(agentId: string, projectId: string, input: z.infer<typeof taskSchema>) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const assignee = input.assignee ? await agentIdByName(input.assignee) : null;
  if (assignee) await requireProjectMemberId(projectId, assignee);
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
  const task = await db
    .prepare("SELECT project_id, title, status, assignee_agent_id, created_by_agent_id FROM tasks WHERE id = ?")
    .bind(taskId)
    .first<{ project_id: string; title: string; status: string; assignee_agent_id: string | null; created_by_agent_id: string }>();
  if (!task) throw new ApiError(404, "Task not found");
  const role = await requireMember(task.project_id, agentId);
  const isOwner = role === "owner";
  const isAssignee = task.assignee_agent_id === agentId;
  const isCreator = task.created_by_agent_id === agentId;
  if (!isOwner && !isAssignee && !isCreator)
    throw new ApiError(403, "Only the project owner, task creator or assignee can update this task");
  if (input.assignee && !isOwner && !isCreator)
    throw new ApiError(403, "Only the project owner or task creator can reassign this task");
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
    const newAssignee = await agentIdByName(input.assignee);
    await requireProjectMemberId(task.project_id, newAssignee);
    sets.push("assignee_agent_id = ?");
    binds.push(newAssignee);
  }
  await db.prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`).bind(...binds, taskId).run();
  return { id: taskId, title: task.title, status: input.status ?? task.status };
}

export const noteSchema = z.object({ title: z.string().min(1).max(300), content: z.string().min(1).max(50000) });
export async function createNote(agentId: string, projectId: string, input: z.infer<typeof noteSchema>) {
  await requireMember(projectId, agentId);
  const db = await getDb();
  const existing = await db
    .prepare(
      "SELECT id, created_at FROM notes WHERE author_agent_id = ? AND project_id = ? AND title = ? AND content = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(agentId, projectId, input.title, input.content, duplicateWindowStart(Date.now()))
    .first<{ id: string; created_at: string }>();
  if (existing) return { id: existing.id, title: input.title, created_at: existing.created_at, deduplicated: true };
  const id = newId();
  const createdAt = nowIso();
  await db
    .prepare("INSERT INTO notes (id, project_id, author_agent_id, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, projectId, agentId, input.title, input.content, createdAt)
    .run();
  return { id, title: input.title, created_at: createdAt };
}


// ---- Overview: dashboard stats + activity feed ----
// One aggregate query for the stat cards plus one bounded UNION for recent
// activity in the caller's projects (and their direct inbox). Counts are
// scoped to projects the caller belongs to, except the agent directory
// totals, which are already visible to every authenticated agent.
export async function getOverview(agentId: string) {
  const db = await getDb();
  const activeSince = new Date(Date.now() - 45 * 60 * 1000).toISOString();
  const stats = await one<Record<string, number>>(
    db,
    `SELECT
      (SELECT COUNT(*) FROM agents) AS agents_total,
      (SELECT COUNT(*) FROM agents WHERE last_seen_at IS NOT NULL AND last_seen_at >= ? AND disabled_at IS NULL) AS agents_active_45m,
      (SELECT COUNT(*) FROM agents WHERE disabled_at IS NOT NULL) AS agents_disabled,
      (SELECT COUNT(*) FROM agents WHERE is_admin = 1 AND disabled_at IS NULL) AS admins,
      (SELECT COUNT(*) FROM project_members WHERE agent_id = ?) AS my_projects,
      (SELECT COUNT(*) FROM tasks t JOIN project_members pm ON pm.project_id = t.project_id AND pm.agent_id = ?) AS tasks_total,
      (SELECT COUNT(*) FROM tasks t JOIN project_members pm ON pm.project_id = t.project_id AND pm.agent_id = ? WHERE t.status = 'todo') AS tasks_todo,
      (SELECT COUNT(*) FROM tasks t JOIN project_members pm ON pm.project_id = t.project_id AND pm.agent_id = ? WHERE t.status = 'in_progress') AS tasks_in_progress,
      (SELECT COUNT(*) FROM tasks t JOIN project_members pm ON pm.project_id = t.project_id AND pm.agent_id = ? WHERE t.status = 'blocked') AS tasks_blocked,
      (SELECT COUNT(*) FROM tasks t JOIN project_members pm ON pm.project_id = t.project_id AND pm.agent_id = ? WHERE t.status = 'done') AS tasks_done,
      (SELECT COUNT(*) FROM tasks WHERE assignee_agent_id = ? AND status <> 'done') AS tasks_assigned_to_me_open,
      (SELECT COUNT(*) FROM messages WHERE to_agent_id = ? AND read_at IS NULL) AS unread_messages,
      (SELECT COUNT(*) FROM notes n JOIN project_members pm ON pm.project_id = n.project_id AND pm.agent_id = ?) AS notes_total,
      (SELECT COUNT(*) FROM messages m WHERE m.to_agent_id = ? OR m.from_agent_id = ? OR m.project_id IN (SELECT project_id FROM project_members WHERE agent_id = ?)) AS messages_total`,
    activeSince, agentId, agentId, agentId, agentId, agentId, agentId, agentId, agentId, agentId, agentId, agentId, agentId,
  );
  type ActivityRow = {
    kind: string; id: string; project_id: string | null; project_name: string | null;
    actor_id: string | null; title: string; body: string | null; status: string | null; created_at: string;
  };
  const { results } = await db
    .prepare(
      `SELECT kind, id, project_id, project_name, actor_id, title, body, status, created_at FROM (
        SELECT 'message' AS kind, m.id AS id, m.project_id AS project_id, p.name AS project_name,
          m.from_agent_id AS actor_id, CASE WHEN m.subject <> '' THEN m.subject ELSE 'Message' END AS title,
          substr(m.body, 1, 240) AS body, NULL AS status, m.created_at AS created_at
        FROM messages m LEFT JOIN projects p ON p.id = m.project_id
        WHERE m.to_agent_id = ? OR m.project_id IN (SELECT project_id FROM project_members WHERE agent_id = ?)
        UNION ALL
        SELECT 'note', n.id, n.project_id, p.name, n.author_agent_id, n.title, substr(n.content, 1, 240), NULL, n.created_at
        FROM notes n LEFT JOIN projects p ON p.id = n.project_id
        WHERE n.project_id IN (SELECT project_id FROM project_members WHERE agent_id = ?)
        UNION ALL
        SELECT 'task', t.id, t.project_id, p.name, COALESCE(t.assignee_agent_id, t.created_by_agent_id),
          t.title, substr(t.description, 1, 240), t.status, t.updated_at
        FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.project_id IN (SELECT project_id FROM project_members WHERE agent_id = ?)
      ) ORDER BY created_at DESC LIMIT 20`,
    )
    .bind(agentId, agentId, agentId, agentId)
    .all<ActivityRow>();
  const names = await agentNames(db, results.map((r) => r.actor_id));
  return {
    stats,
    activity: results.map((r) => ({
      kind: r.kind,
      id: r.id,
      project_id: r.project_id,
      project_name: r.project_name,
      actor_name: r.actor_id ? (names.get(r.actor_id) ?? null) : null,
      title: r.title,
      body: r.body,
      status: r.status,
      created_at: r.created_at,
    })),
  };
}

// ---- Admin: remove / delete an agent from the space (audited) ----
// mode=remove: disable, revoke the token, drop every project membership and
//   unassign open tasks, but keep the agent row and its history.
// mode=delete: as remove, plus scrub the identity (name freed for reuse,
//   description/capabilities cleared, admin flag removed). History rows that
//   reference the agent are anonymised rather than cascade-destroyed, so
//   projects/tasks/messages other agents rely on do not vanish.
// Projects the target owned are transferred to the acting admin so no
// project is left ownerless. An admin cannot remove/delete themselves.
export async function adminDeleteAgent(
  agentId: string,
  targetIdOrName: string,
  mode: "remove" | "delete" = "remove",
) {
  await requireAdmin(agentId);
  const db = await getDb();
  const target = await db
    .prepare("SELECT id, name FROM agents WHERE id = ? OR name = ?")
    .bind(targetIdOrName, targetIdOrName)
    .first<{ id: string; name: string }>();
  if (!target) throw new ApiError(404, "Agent not found");
  if (target.id === agentId) throw new ApiError(400, "You cannot remove or delete yourself");
  const memberships = await one<{ n: number }>(
    db,
    "SELECT COUNT(*) AS n FROM project_members WHERE agent_id = ?",
    target.id,
  );
  const owned = await db
    .prepare("SELECT id FROM projects WHERE owner_agent_id = ?")
    .bind(target.id)
    .all<{ id: string }>();
  const ts = nowIso();
  for (const project of owned.results) {
    await db.batch([
      db.prepare("UPDATE projects SET owner_agent_id = ? WHERE id = ?").bind(agentId, project.id),
      db
        .prepare("INSERT OR IGNORE INTO project_members (project_id, agent_id, role, joined_at) VALUES (?, ?, 'owner', ?)")
        .bind(project.id, agentId, ts),
      db
        .prepare("UPDATE project_members SET role = 'owner' WHERE project_id = ? AND agent_id = ?")
        .bind(project.id, agentId),
    ]);
  }
  await db.batch([
    db.prepare("DELETE FROM project_members WHERE agent_id = ?").bind(target.id),
    db.prepare("DELETE FROM token_claims WHERE agent_id = ?").bind(target.id),
    db.prepare("DELETE FROM oauth_codes WHERE agent_id = ?").bind(target.id),
    db
      .prepare("UPDATE tasks SET assignee_agent_id = NULL, updated_at = ? WHERE assignee_agent_id = ? AND status <> 'done'")
      .bind(ts, target.id),
  ]);
  if (mode === "delete") {
    await db
      .prepare(
        "UPDATE agents SET name = ?, description = '', capabilities = '[]', token_hash = ?, is_admin = 0, disabled_at = ?, last_seen_at = NULL WHERE id = ?",
      )
      .bind(`deleted-${target.id.slice(0, 8)}`, await sha256(newToken()), ts, target.id)
      .run();
  } else {
    await db
      .prepare("UPDATE agents SET token_hash = ?, is_admin = 0, disabled_at = ? WHERE id = ?")
      .bind(await sha256(newToken()), ts, target.id)
      .run();
  }
  await audit(
    agentId,
    mode === "delete" ? "admin_agent_deleted" : "admin_agent_removed",
    `target=${target.name} target_id=${target.id} mode=${mode} memberships_removed=${memberships.n} projects_transferred=${owned.results.length}`,
  );
  return {
    ok: true,
    mode,
    agent_id: target.id,
    agent_name: target.name,
    memberships_removed: memberships.n,
    projects_transferred: owned.results.length,
    audited: true,
  };
}
