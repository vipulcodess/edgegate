-- Migration: 0001_create_request_logs.sql
-- Stores per-request telemetry, cache status, token usage, latency, and cost savings.

CREATE TABLE IF NOT EXISTS request_logs (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  primary_model TEXT NOT NULL,
  model TEXT NOT NULL,
  cache_status TEXT NOT NULL,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_saved_usd REAL NOT NULL DEFAULT 0,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  total_attempts INTEGER NOT NULL DEFAULT 0,
  is_streaming INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
);

CREATE INDEX IF NOT EXISTS idx_request_logs_created_at
  ON request_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_request_logs_tenant_created
  ON request_logs (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_request_logs_model_created
  ON request_logs (model, created_at DESC);
