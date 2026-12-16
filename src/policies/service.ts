import { resolveRateLimits } from "../ratelimit/limiter";
import type {
  PromptInjectionMode,
  TenantPolicyConfig,
  TenantPolicyUpdateInput,
  WorkerEnv,
} from "../types";

interface TenantPolicyRow {
  tenant_id: string;
  pii_redaction_enabled: number;
  prompt_injection_mode: string;
  prompt_injection_threshold: number;
  rpm_limit: number;
  tpm_limit: number;
  monthly_request_quota: number | null;
  monthly_token_quota: number | null;
  updated_at: number;
}

const DEFAULT_INJECTION_THRESHOLD = 0.65;

function parseEnvPiiEnabled(env: WorkerEnv): boolean {
  const raw = env.PII_REDACTION_ENABLED?.trim().toLowerCase();
  return raw !== "false" && raw !== "off" && raw !== "0";
}

function parseEnvInjectionMode(env: WorkerEnv): PromptInjectionMode {
  const raw = env.PROMPT_INJECTION_MODE?.trim().toLowerCase();
  if (raw === "off" || raw === "disabled" || raw === "false") {
    return "off";
  }
  if (raw === "warn") {
    return "warn";
  }
  return "block";
}

function parseEnvInjectionThreshold(env: WorkerEnv): number {
  const parsed = env.PROMPT_INJECTION_THRESHOLD
    ? Number.parseFloat(env.PROMPT_INJECTION_THRESHOLD)
    : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return DEFAULT_INJECTION_THRESHOLD;
  }
  return Math.min(1, Math.max(0.1, Number(parsed.toFixed(2))));
}

function normalizePromptInjectionMode(raw: string): PromptInjectionMode {
  if (raw === "off" || raw === "warn" || raw === "block") {
    return raw;
  }
  return "block";
}

function rowToPolicyConfig(row: TenantPolicyRow): TenantPolicyConfig {
  return {
    tenantId: row.tenant_id,
    piiRedactionEnabled: row.pii_redaction_enabled === 1,
    promptInjectionMode: normalizePromptInjectionMode(row.prompt_injection_mode),
    promptInjectionThreshold: Math.min(
      1,
      Math.max(0.1, Number(row.prompt_injection_threshold.toFixed(2))),
    ),
    rpmLimit: row.rpm_limit,
    tpmLimit: row.tpm_limit,
    monthlyRequestQuota: row.monthly_request_quota ?? null,
    monthlyTokenQuota: row.monthly_token_quota ?? null,
    updatedAt: row.updated_at,
    isDefault: false,
  };
}

export function buildDefaultPolicy(env: WorkerEnv, tenantId: string): TenantPolicyConfig {
  const { rpmLimit, tpmLimit } = resolveRateLimits(env);
  return {
    tenantId,
    piiRedactionEnabled: parseEnvPiiEnabled(env),
    promptInjectionMode: parseEnvInjectionMode(env),
    promptInjectionThreshold: parseEnvInjectionThreshold(env),
    rpmLimit,
    tpmLimit,
    monthlyRequestQuota: null,
    monthlyTokenQuota: null,
    updatedAt: 0,
    isDefault: true,
  };
}

export async function getStoredTenantPolicy(
  db: D1Database | undefined,
  tenantId: string,
): Promise<TenantPolicyConfig | null> {
  if (!db) {
    return null;
  }

  const candidates =
    tenantId === "tenant:default" ? ["tenant:default", "default"] : [tenantId];

  try {
    for (const candidate of candidates) {
      const row = await db
        .prepare(
          `SELECT tenant_id, pii_redaction_enabled, prompt_injection_mode, prompt_injection_threshold,
                  rpm_limit, tpm_limit, monthly_request_quota, monthly_token_quota, updated_at
           FROM tenant_policies
           WHERE tenant_id = ?1
           LIMIT 1`,
        )
        .bind(candidate)
        .first<TenantPolicyRow>();

      if (row) {
        return rowToPolicyConfig(row);
      }
    }
  } catch {
    // Table may not exist in older test fixtures that only apply migrations 0001/0002.
    return null;
  }

  return null;
}

export async function getEffectiveTenantPolicy(
  env: WorkerEnv,
  tenantId: string,
): Promise<TenantPolicyConfig> {
  const stored = await getStoredTenantPolicy(env.DB, tenantId);
  if (stored) {
    return stored;
  }
  return buildDefaultPolicy(env, tenantId);
}

export function validatePolicyUpdate(
  raw: unknown,
): { ok: true; value: TenantPolicyUpdateInput } | { ok: false; message: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, message: "Request body must be a JSON object" };
  }

  const body = raw as Record<string, unknown>;
  const value: TenantPolicyUpdateInput = {};

  if (body.piiRedactionEnabled !== undefined) {
    if (typeof body.piiRedactionEnabled !== "boolean") {
      return { ok: false, message: "piiRedactionEnabled must be a boolean" };
    }
    value.piiRedactionEnabled = body.piiRedactionEnabled;
  }

  if (body.promptInjectionMode !== undefined) {
    if (
      body.promptInjectionMode !== "block" &&
      body.promptInjectionMode !== "warn" &&
      body.promptInjectionMode !== "off"
    ) {
      return { ok: false, message: "promptInjectionMode must be 'block', 'warn', or 'off'" };
    }
    value.promptInjectionMode = body.promptInjectionMode;
  }

  if (body.promptInjectionThreshold !== undefined) {
    if (
      typeof body.promptInjectionThreshold !== "number" ||
      !Number.isFinite(body.promptInjectionThreshold) ||
      body.promptInjectionThreshold < 0.1 ||
      body.promptInjectionThreshold > 1
    ) {
      return {
        ok: false,
        message: "promptInjectionThreshold must be a number between 0.1 and 1.0",
      };
    }
    value.promptInjectionThreshold = Number(body.promptInjectionThreshold.toFixed(2));
  }

  if (body.rpmLimit !== undefined) {
    if (
      typeof body.rpmLimit !== "number" ||
      !Number.isInteger(body.rpmLimit) ||
      body.rpmLimit < 1 ||
      body.rpmLimit > 1_000_000
    ) {
      return { ok: false, message: "rpmLimit must be an integer between 1 and 1000000" };
    }
    value.rpmLimit = body.rpmLimit;
  }

  if (body.tpmLimit !== undefined) {
    if (
      typeof body.tpmLimit !== "number" ||
      !Number.isInteger(body.tpmLimit) ||
      body.tpmLimit < 100 ||
      body.tpmLimit > 100_000_000
    ) {
      return { ok: false, message: "tpmLimit must be an integer between 100 and 100000000" };
    }
    value.tpmLimit = body.tpmLimit;
  }

  if (body.monthlyRequestQuota !== undefined) {
    if (
      body.monthlyRequestQuota !== null &&
      (typeof body.monthlyRequestQuota !== "number" ||
        !Number.isInteger(body.monthlyRequestQuota) ||
        body.monthlyRequestQuota < 1)
    ) {
      return {
        ok: false,
        message: "monthlyRequestQuota must be null or a positive integer",
      };
    }
    value.monthlyRequestQuota = body.monthlyRequestQuota;
  }

  if (body.monthlyTokenQuota !== undefined) {
    if (
      body.monthlyTokenQuota !== null &&
      (typeof body.monthlyTokenQuota !== "number" ||
        !Number.isInteger(body.monthlyTokenQuota) ||
        body.monthlyTokenQuota < 1)
    ) {
      return {
        ok: false,
        message: "monthlyTokenQuota must be null or a positive integer",
      };
    }
    value.monthlyTokenQuota = body.monthlyTokenQuota;
  }

  if (Object.keys(value).length === 0) {
    return { ok: false, message: "At least one policy field must be provided" };
  }

  return { ok: true, value };
}

export async function upsertTenantPolicy(
  db: D1Database,
  env: WorkerEnv,
  tenantId: string,
  input: TenantPolicyUpdateInput,
): Promise<TenantPolicyConfig> {
  const current = await getEffectiveTenantPolicy(env, tenantId);
  const now = Date.now();

  const next: TenantPolicyConfig = {
    tenantId,
    piiRedactionEnabled: input.piiRedactionEnabled ?? current.piiRedactionEnabled,
    promptInjectionMode: input.promptInjectionMode ?? current.promptInjectionMode,
    promptInjectionThreshold:
      input.promptInjectionThreshold ?? current.promptInjectionThreshold,
    rpmLimit: input.rpmLimit ?? current.rpmLimit,
    tpmLimit: input.tpmLimit ?? current.tpmLimit,
    monthlyRequestQuota:
      input.monthlyRequestQuota !== undefined
        ? input.monthlyRequestQuota
        : current.monthlyRequestQuota,
    monthlyTokenQuota:
      input.monthlyTokenQuota !== undefined
        ? input.monthlyTokenQuota
        : current.monthlyTokenQuota,
    updatedAt: now,
    isDefault: false,
  };

  await db
    .prepare(
      `INSERT INTO tenant_policies (
        tenant_id, pii_redaction_enabled, prompt_injection_mode, prompt_injection_threshold,
        rpm_limit, tpm_limit, monthly_request_quota, monthly_token_quota, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(tenant_id) DO UPDATE SET
        pii_redaction_enabled = excluded.pii_redaction_enabled,
        prompt_injection_mode = excluded.prompt_injection_mode,
        prompt_injection_threshold = excluded.prompt_injection_threshold,
        rpm_limit = excluded.rpm_limit,
        tpm_limit = excluded.tpm_limit,
        monthly_request_quota = excluded.monthly_request_quota,
        monthly_token_quota = excluded.monthly_token_quota,
        updated_at = excluded.updated_at`,
    )
    .bind(
      next.tenantId,
      next.piiRedactionEnabled ? 1 : 0,
      next.promptInjectionMode,
      next.promptInjectionThreshold,
      next.rpmLimit,
      next.tpmLimit,
      next.monthlyRequestQuota,
      next.monthlyTokenQuota,
      next.updatedAt,
    )
    .run();

  // Keep tenants table rate-limit & quota overrides in sync when a tenant row exists.
  try {
    await db
      .prepare(
        `UPDATE tenants
         SET rpm_limit = ?1,
             tpm_limit = ?2,
             monthly_request_quota = ?3,
             monthly_token_quota = ?4,
             updated_at = ?5
         WHERE id = ?6`,
      )
      .bind(
        next.rpmLimit,
        next.tpmLimit,
        next.monthlyRequestQuota,
        next.monthlyTokenQuota,
        now,
        tenantId,
      )
      .run();
  } catch {
    // tenants table may not be initialized in minimal D1 test environments
  }

  return next;
}

export async function resetTenantPolicy(
  db: D1Database,
  env: WorkerEnv,
  tenantId: string,
): Promise<TenantPolicyConfig> {
  await db
    .prepare(`DELETE FROM tenant_policies WHERE tenant_id = ?1`)
    .bind(tenantId)
    .run();

  try {
    await db
      .prepare(
        `UPDATE tenants
         SET rpm_limit = NULL,
             tpm_limit = NULL,
             monthly_request_quota = NULL,
             monthly_token_quota = NULL,
             updated_at = ?1
         WHERE id = ?2`,
      )
      .bind(Date.now(), tenantId)
      .run();
  } catch {
    // tenants table may not be initialized in minimal D1 test environments
  }

  return buildDefaultPolicy(env, tenantId);
}
