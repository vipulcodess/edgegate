import type {
  ApiKeySummary,
  ClerkAuthContext,
  PlanQuotas,
  PlanTier,
  QuotaUsageSummary,
  TenantRecord,
  WorkerEnv,
} from "../types";
import { deriveTenantIdFromClerk } from "./clerk";
import { isPlanTier, resolveDefaultPlanTier, resolveEffectiveQuotas } from "./plans";

const CREATE_TENANTS_SQL = `CREATE TABLE IF NOT EXISTS tenants (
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
)`;

const CREATE_API_KEYS_SQL = `CREATE TABLE IF NOT EXISTS api_keys (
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
)`;

const CREATE_AUTH_INDEXES_SQL = [
  "CREATE INDEX IF NOT EXISTS idx_tenants_clerk_org_id ON tenants (clerk_org_id)",
  "CREATE INDEX IF NOT EXISTS idx_tenants_clerk_user_id ON tenants (clerk_user_id)",
  "CREATE INDEX IF NOT EXISTS idx_api_keys_key_hash ON api_keys (key_hash)",
  "CREATE INDEX IF NOT EXISTS idx_api_keys_tenant_revoked ON api_keys (tenant_id, revoked_at, created_at DESC)",
];

interface TenantRow {
  id: string;
  clerk_org_id: string | null;
  clerk_user_id: string | null;
  name: string | null;
  plan_tier: string;
  rpm_limit: number | null;
  tpm_limit: number | null;
  monthly_request_quota: number | null;
  monthly_token_quota: number | null;
  created_at: number;
  updated_at: number;
}

interface ApiKeyRow {
  id: string;
  tenant_id: string;
  clerk_org_id: string | null;
  created_by_user_id: string;
  name: string;
  key_prefix: string;
  plan_tier: string | null;
  scopes: string;
  last_used_at: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}

interface ApiKeyWithTenantRow extends ApiKeyRow {
  tenant_clerk_org_id: string | null;
  tenant_clerk_user_id: string | null;
  tenant_name: string | null;
  tenant_plan_tier: string;
  tenant_rpm_limit: number | null;
  tenant_tpm_limit: number | null;
  tenant_monthly_request_quota: number | null;
  tenant_monthly_token_quota: number | null;
  tenant_created_at: number;
  tenant_updated_at: number;
}

export function isEdgeGateApiKeyFormat(token: string): boolean {
  return /^eg_(live|test)_[a-f0-9]{24,}$/i.test(token.trim());
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function ensureAuthSchema(db: D1Database): Promise<void> {
  await db.prepare(CREATE_TENANTS_SQL).run();
  await db.prepare(CREATE_API_KEYS_SQL).run();
  for (const sql of CREATE_AUTH_INDEXES_SQL) {
    await db.prepare(sql).run();
  }
}

function mapTenantRow(row: TenantRow): TenantRecord {
  return {
    id: row.id,
    clerkOrgId: row.clerk_org_id,
    clerkUserId: row.clerk_user_id,
    name: row.name,
    planTier: isPlanTier(row.plan_tier) ? row.plan_tier : "free",
    rpmLimit: row.rpm_limit,
    tpmLimit: row.tpm_limit,
    monthlyRequestQuota: row.monthly_request_quota,
    monthlyTokenQuota: row.monthly_token_quota,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapApiKeyRow(row: ApiKeyRow): ApiKeySummary {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    clerkOrgId: row.clerk_org_id,
    createdByUserId: row.created_by_user_id,
    name: row.name,
    keyPrefix: row.key_prefix,
    planTier: row.plan_tier && isPlanTier(row.plan_tier) ? row.plan_tier : null,
    scopes: row.scopes
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

export async function getOrProvisionTenant(
  db: D1Database,
  env: WorkerEnv,
  auth: ClerkAuthContext,
  nowMs = Date.now(),
): Promise<TenantRecord> {
  await ensureAuthSchema(db);
  const tenantId = deriveTenantIdFromClerk(auth);
  const existing = await db
    .prepare("SELECT * FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<TenantRow>();

  if (existing) {
    if (auth.planTier && auth.planTier !== existing.plan_tier) {
      await db
        .prepare("UPDATE tenants SET plan_tier = ?, updated_at = ? WHERE id = ?")
        .bind(auth.planTier, nowMs, tenantId)
        .run();
      return {
        ...mapTenantRow(existing),
        planTier: auth.planTier,
        updatedAt: nowMs,
      };
    }
    return mapTenantRow(existing);
  }

  const initialPlan = auth.planTier ?? resolveDefaultPlanTier(env);
  await db
    .prepare(
      `INSERT INTO tenants (
        id, clerk_org_id, clerk_user_id, name, plan_tier,
        rpm_limit, tpm_limit, monthly_request_quota, monthly_token_quota,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    )
    .bind(
      tenantId,
      auth.orgId,
      auth.userId,
      auth.orgSlug ?? null,
      initialPlan,
      nowMs,
      nowMs,
    )
    .run();

  return {
    id: tenantId,
    clerkOrgId: auth.orgId,
    clerkUserId: auth.userId,
    name: auth.orgSlug ?? null,
    planTier: initialPlan,
    rpmLimit: null,
    tpmLimit: null,
    monthlyRequestQuota: null,
    monthlyTokenQuota: null,
    createdAt: nowMs,
    updatedAt: nowMs,
  };
}

export async function updateTenantPlan(
  db: D1Database,
  tenantId: string,
  planTier: PlanTier,
  overrides?: {
    rpmLimit?: number | null;
    tpmLimit?: number | null;
    monthlyRequestQuota?: number | null;
    monthlyTokenQuota?: number | null;
  },
  nowMs = Date.now(),
): Promise<TenantRecord | null> {
  await ensureAuthSchema(db);
  const existing = await db
    .prepare("SELECT * FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<TenantRow>();
  if (!existing) {
    return null;
  }

  const rpmLimit = overrides?.rpmLimit !== undefined ? overrides.rpmLimit : existing.rpm_limit;
  const tpmLimit = overrides?.tpmLimit !== undefined ? overrides.tpmLimit : existing.tpm_limit;
  const monthlyRequestQuota =
    overrides?.monthlyRequestQuota !== undefined
      ? overrides.monthlyRequestQuota
      : existing.monthly_request_quota;
  const monthlyTokenQuota =
    overrides?.monthlyTokenQuota !== undefined
      ? overrides.monthlyTokenQuota
      : existing.monthly_token_quota;

  await db
    .prepare(
      `UPDATE tenants
       SET plan_tier = ?, rpm_limit = ?, tpm_limit = ?,
           monthly_request_quota = ?, monthly_token_quota = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      planTier,
      rpmLimit,
      tpmLimit,
      monthlyRequestQuota,
      monthlyTokenQuota,
      nowMs,
      tenantId,
    )
    .run();

  const updated = await db
    .prepare("SELECT * FROM tenants WHERE id = ?")
    .bind(tenantId)
    .first<TenantRow>();
  return updated ? mapTenantRow(updated) : null;
}

export interface IssueApiKeyInput {
  name: string;
  scopes?: string[];
  expiresAt?: number | null;
  planTier?: PlanTier | null;
}

export type IssueApiKeyResult =
  | { ok: true; apiKey: string; key: ApiKeySummary }
  | { ok: false; code: string; message: string; status: number };

export async function issueApiKey(
  db: D1Database,
  env: WorkerEnv,
  auth: ClerkAuthContext,
  input: IssueApiKeyInput,
  nowMs = Date.now(),
): Promise<IssueApiKeyResult> {
  const tenant = await getOrProvisionTenant(db, env, auth, nowMs);
  const quotas = resolveEffectiveQuotas(tenant);

  const countRow = await db
    .prepare(
      "SELECT COUNT(*) AS active_count FROM api_keys WHERE tenant_id = ? AND revoked_at IS NULL",
    )
    .bind(tenant.id)
    .first<{ active_count: number }>();

  const activeCount = Number(countRow?.active_count ?? 0);
  if (activeCount >= quotas.maxApiKeys) {
    return {
      ok: false,
      code: "api_key_limit_reached",
      message: `Plan '${tenant.planTier}' allows at most ${quotas.maxApiKeys} active API keys`,
      status: 403,
    };
  }

  const prefixMode =
    (env.ENVIRONMENT as string | undefined) === "production" ? "eg_live_" : "eg_test_";
  const secretHex = randomHex(20);
  const rawKey = `${prefixMode}${secretHex}`;
  const keyPrefix = `${prefixMode}${secretHex.slice(0, 8)}`;
  const keyHash = await sha256Hex(rawKey);
  const id = `key_${crypto.randomUUID()}`;
  const scopes =
    input.scopes && input.scopes.length > 0 ? input.scopes.join(",") : "chat:write";

  await db
    .prepare(
      `INSERT INTO api_keys (
        id, tenant_id, clerk_org_id, created_by_user_id, name,
        key_prefix, key_hash, plan_tier, scopes, last_used_at, expires_at, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
    )
    .bind(
      id,
      tenant.id,
      auth.orgId,
      auth.userId,
      input.name.trim(),
      keyPrefix,
      keyHash,
      input.planTier ?? null,
      scopes,
      input.expiresAt ?? null,
      nowMs,
    )
    .run();

  return {
    ok: true,
    apiKey: rawKey,
    key: {
      id,
      tenantId: tenant.id,
      clerkOrgId: auth.orgId,
      createdByUserId: auth.userId,
      name: input.name.trim(),
      keyPrefix,
      planTier: input.planTier ?? null,
      scopes: scopes.split(","),
      lastUsedAt: null,
      expiresAt: input.expiresAt ?? null,
      revokedAt: null,
      createdAt: nowMs,
    },
  };
}

export async function listApiKeys(db: D1Database, tenantId: string): Promise<ApiKeySummary[]> {
  await ensureAuthSchema(db);
  const result = await db
    .prepare(
      `SELECT id, tenant_id, clerk_org_id, created_by_user_id, name, key_prefix,
              plan_tier, scopes, last_used_at, expires_at, revoked_at, created_at
       FROM api_keys
       WHERE tenant_id = ?
       ORDER BY created_at DESC`,
    )
    .bind(tenantId)
    .all<ApiKeyRow>();

  return (result.results ?? []).map(mapApiKeyRow);
}

export async function revokeApiKey(
  db: D1Database,
  tenantId: string,
  keyId: string,
  nowMs = Date.now(),
): Promise<boolean> {
  await ensureAuthSchema(db);
  const existing = await db
    .prepare("SELECT id, revoked_at FROM api_keys WHERE id = ? AND tenant_id = ?")
    .bind(keyId, tenantId)
    .first<{ id: string; revoked_at: number | null }>();

  if (!existing || existing.revoked_at !== null) {
    return false;
  }

  await db
    .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND tenant_id = ?")
    .bind(nowMs, keyId, tenantId)
    .run();
  return true;
}

export interface AuthenticatedApiKeyResult {
  tenant: TenantRecord;
  key: ApiKeySummary;
  quotas: PlanQuotas;
}

export async function authenticateApiKey(
  db: D1Database,
  rawKey: string,
  ctx?: ExecutionContext,
  nowMs = Date.now(),
): Promise<AuthenticatedApiKeyResult | null> {
  await ensureAuthSchema(db);
  const keyHash = await sha256Hex(rawKey.trim());
  const row = await db
    .prepare(
      `SELECT k.id, k.tenant_id, k.clerk_org_id, k.created_by_user_id, k.name, k.key_prefix,
              k.plan_tier, k.scopes, k.last_used_at, k.expires_at, k.revoked_at, k.created_at,
              t.clerk_org_id AS tenant_clerk_org_id,
              t.clerk_user_id AS tenant_clerk_user_id,
              t.name AS tenant_name,
              t.plan_tier AS tenant_plan_tier,
              t.rpm_limit AS tenant_rpm_limit,
              t.tpm_limit AS tenant_tpm_limit,
              t.monthly_request_quota AS tenant_monthly_request_quota,
              t.monthly_token_quota AS tenant_monthly_token_quota,
              t.created_at AS tenant_created_at,
              t.updated_at AS tenant_updated_at
       FROM api_keys k
       INNER JOIN tenants t ON t.id = k.tenant_id
       WHERE k.key_hash = ?`,
    )
    .bind(keyHash)
    .first<ApiKeyWithTenantRow>();

  if (!row) {
    return null;
  }
  if (row.revoked_at !== null) {
    return null;
  }
  if (row.expires_at !== null && row.expires_at <= nowMs) {
    return null;
  }

  const key = mapApiKeyRow(row);
  const tenant: TenantRecord = {
    id: row.tenant_id,
    clerkOrgId: row.tenant_clerk_org_id,
    clerkUserId: row.tenant_clerk_user_id,
    name: row.tenant_name,
    planTier: isPlanTier(row.tenant_plan_tier) ? row.tenant_plan_tier : "free",
    rpmLimit: row.tenant_rpm_limit,
    tpmLimit: row.tenant_tpm_limit,
    monthlyRequestQuota: row.tenant_monthly_request_quota,
    monthlyTokenQuota: row.tenant_monthly_token_quota,
    createdAt: row.tenant_created_at,
    updatedAt: row.tenant_updated_at,
  };
  const quotas = resolveEffectiveQuotas(tenant, key.planTier);

  const touchPromise = db
    .prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?")
    .bind(nowMs, key.id)
    .run()
    .catch((err) => {
      console.error(
        JSON.stringify({
          level: "error",
          message: "api_key_last_used_update_failed",
          keyId: key.id,
          error: err instanceof Error ? err.message : "Unknown error",
        }),
      );
    });

  if (ctx) {
    ctx.waitUntil(touchPromise);
  } else {
    await touchPromise;
  }

  return { tenant, key, quotas };
}

export function getUtcMonthStartMs(nowMs = Date.now()): number {
  const date = new Date(nowMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0);
}

export async function getMonthlyQuotaUsage(
  db: D1Database | undefined,
  tenantId: string,
  quotas: PlanQuotas,
  nowMs = Date.now(),
): Promise<QuotaUsageSummary> {
  const monthStartMs = getUtcMonthStartMs(nowMs);
  let requestsUsed = 0;
  let tokensUsed = 0;

  if (db) {
    try {
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS requests_used, COALESCE(SUM(total_tokens), 0) AS tokens_used
           FROM request_logs
           WHERE tenant_id = ? AND created_at >= ? AND status >= 200 AND status < 400`,
        )
        .bind(tenantId, monthStartMs)
        .first<{ requests_used: number; tokens_used: number }>();

      requestsUsed = Number(row?.requests_used ?? 0);
      tokensUsed = Number(row?.tokens_used ?? 0);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("no such table")) {
        throw error;
      }
    }
  }

  return {
    monthStartMs,
    requestsUsed,
    tokensUsed,
    requestsLimit: quotas.monthlyRequestQuota,
    tokensLimit: quotas.monthlyTokenQuota,
    requestsRemaining: Math.max(0, quotas.monthlyRequestQuota - requestsUsed),
    tokensRemaining: Math.max(0, quotas.monthlyTokenQuota - tokensUsed),
  };
}
