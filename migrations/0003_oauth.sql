-- OAuth 2.1 authorisation for MCP clients (authorization-code grant + PKCE).
-- Clients are public (no secret) unless client_secret_hash is set.
-- Authorisation codes are stored only as SHA-256 hashes, expire in minutes,
-- and are single-use. Timestamps are ISO-8601 UTC strings.

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT,
  redirect_uris TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_oauth_codes_agent ON oauth_codes(agent_id, created_at);
