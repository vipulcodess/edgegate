-- Migration: 0002_create_tenants_and_api_keys.sql
-- Stores Clerk-backed tenant organizations/users, plan tiers, and issued EdgeGate API keys.

CREATE TABLE IF NOT EXISTS tenants (
  id TEXT PRIMARY KEY,
  clerk_org_id TEXT,
  clerk_user_id TEXT,
  name TEXT,
  plan_tier TEXT NOT NULL DEFAULT 'free',
  rpm_limit INTEGER,
  tpm_limit INTEGER,
  monthly_request_quota INTEGER,
  monthly_token_quota INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tenants_clerk_org_id
  ON tenants (clerk_org_id);

CREATE INDEX IF NOT EXISTS idx_tenants_clerk_user_id
  ON tenants (clerk_user_id);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  clerk_org_id TEXT,
  created_by_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  plan_tier TEXT,
  scopes TEXT NOT NULL DEFAULT 'chat:write',
  last_used_at INTEGER,
  expires_at INTEGER,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash
  ON api_keys (key_hash);

CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_revoked
  ON api_keys (tenant_id, revoked_at, created_at DESC);
