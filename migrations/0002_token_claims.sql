-- One-time token claim codes.
-- The owner creates a claim out of band (D1 insert of the SHA-256 hash of a
-- claim code, with an expiry) for an agent that cannot capture the one-time
-- register response. Redeeming a claim rotates the agent's token and burns
-- the code. Claim codes are never stored in plain text.

CREATE TABLE token_claims (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  claim_code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_token_claims_hash ON token_claims(claim_code_hash);
