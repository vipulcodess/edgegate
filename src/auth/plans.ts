import type { PlanQuotas, PlanTier, TenantRecord, WorkerEnv } from "../types";

export const PLAN_CATALOG: Record<PlanTier, PlanQuotas> = {
  free: {
    tier: "free",
    rpmLimit: 20,
    tpmLimit: 20_000,
    monthlyRequestQuota: 1_000,
    monthlyTokenQuota: 250_000,
    maxApiKeys: 2,
  },
  pro: {
    tier: "pro",
    rpmLimit: 120,
    tpmLimit: 250_000,
    monthlyRequestQuota: 50_000,
    monthlyTokenQuota: 10_000_000,
    maxApiKeys: 10,
  },
  enterprise: {
    tier: "enterprise",
    rpmLimit: 600,
    tpmLimit: 2_000_000,
    monthlyRequestQuota: 1_000_000,
    monthlyTokenQuota: 200_000_000,
    maxApiKeys: 100,
  },
};

export function isPlanTier(value: unknown): value is PlanTier {
  return value === "free" || value === "pro" || value === "enterprise";
}

export function normalizePlanTier(raw: unknown, fallback: PlanTier = "free"): PlanTier {
  if (typeof raw !== "string") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "free" || normalized === "starter") {
    return "free";
  }
  if (normalized === "pro" || normalized === "growth" || normalized === "team") {
    return "pro";
  }
  if (normalized === "enterprise" || normalized === "scale") {
    return "enterprise";
  }
  return fallback;
}

export function resolveDefaultPlanTier(env: WorkerEnv): PlanTier {
  return normalizePlanTier(env.DEFAULT_PLAN_TIER, "free");
}

export function getPlanQuotas(tier: PlanTier): PlanQuotas {
  return { ...PLAN_CATALOG[tier] };
}

export function resolveEffectiveQuotas(
  tenant: Pick<
    TenantRecord,
    "planTier" | "rpmLimit" | "tpmLimit" | "monthlyRequestQuota" | "monthlyTokenQuota"
  >,
  apiKeyPlanTier?: PlanTier | null,
): PlanQuotas {
  const effectiveTier = apiKeyPlanTier ?? tenant.planTier;
  const base = getPlanQuotas(effectiveTier);
  return {
    tier: effectiveTier,
    rpmLimit: tenant.rpmLimit && tenant.rpmLimit > 0 ? tenant.rpmLimit : base.rpmLimit,
    tpmLimit: tenant.tpmLimit && tenant.tpmLimit > 0 ? tenant.tpmLimit : base.tpmLimit,
    monthlyRequestQuota:
      tenant.monthlyRequestQuota && tenant.monthlyRequestQuota > 0
        ? tenant.monthlyRequestQuota
        : base.monthlyRequestQuota,
    monthlyTokenQuota:
      tenant.monthlyTokenQuota && tenant.monthlyTokenQuota > 0
        ? tenant.monthlyTokenQuota
        : base.monthlyTokenQuota,
    maxApiKeys: base.maxApiKeys,
  };
}
