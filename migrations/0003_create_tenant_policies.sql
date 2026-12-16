-- Migration: 0003_create_tenant_policies.sql
-- Stores per-tenant guardrail rules and rate-limit policy overrides synced with the dashboard.

CREATE TABLE IF NOT EXISTS tenant_policies (
  tenant_id TEXT PRIMARY KEY,
  pii_redaction_enabled INTEGER NOT NULL DEFAULT 1,
  prompt_injection_mode TEXT NOT NULL DEFAULT 'block',
  prompt_injection_threshold REAL NOT NULL DEFAULT 0.65,
  rpm_limit INTEGER NOT NULL DEFAULT 60,
  tpm_limit INTEGER NOT NULL DEFAULT 100000,
  monthly_request_quota INTEGER,
  monthly_token_quota INTEGER,
  updated_at INTEGER NOT NULL
);
