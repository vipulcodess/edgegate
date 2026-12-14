import type {
  ClerkAuthContext,
  PlanQuotas,
  QuotaUsageSummary,
  ResolvedAuthContext,
  WorkerEnv,
} from "../types";
import { resolveRateLimits, resolveTenantId } from "../ratelimit/limiter";
import {
  authenticateApiKey,
  getMonthlyQuotaUsage,
  getOrProvisionTenant,
  isEdgeGateApiKeyFormat,
  issueApiKey,
  listApiKeys,
  revokeApiKey,
  updateTenantPlan,
} from "./api-keys";
import {
  deriveTenantIdFromClerk,
  extractBearerToken,
  isClerkConfigured,
  isJwtFormat,
  isOrgAdmin,
  verifyClerkJwt,
} from "./clerk";
import {
  getPlanQuotas,
  isPlanTier,
  resolveDefaultPlanTier,
  resolveEffectiveQuotas,
} from "./plans";

function errorResponse(
  code: string,
  message: string,
  status: number,
  headers?: HeadersInit,
): Response {
  return Response.json({ error: { code, message } }, { status, headers });
}

export function applyQuotaHeaders(
  headers: Headers,
  auth: ResolvedAuthContext,
  usage?: QuotaUsageSummary | null,
): void {
  if (auth.mode === "legacy") {
    return;
  }
  headers.set("X-EdgeGate-Plan", auth.planTier);
  headers.set("X-EdgeGate-Tenant-Id", auth.tenantId);
  if (usage) {
    headers.set("X-EdgeGate-Quota-Requests-Limit", String(usage.requestsLimit));
    headers.set("X-EdgeGate-Quota-Requests-Remaining", String(usage.requestsRemaining));
    headers.set("X-EdgeGate-Quota-Tokens-Limit", String(usage.tokensLimit));
    headers.set("X-EdgeGate-Quota-Tokens-Remaining", String(usage.tokensRemaining));
  } else {
    headers.set("X-EdgeGate-Quota-Requests-Limit", String(auth.quotas.monthlyRequestQuota));
    headers.set("X-EdgeGate-Quota-Tokens-Limit", String(auth.quotas.monthlyTokenQuota));
  }
}

export type ProxyAuthResult =
  | { ok: true; auth: ResolvedAuthContext; upstreamApiKey: string }
  | { ok: false; response: Response };

export async function authenticateProxyRequest(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContext,
): Promise<ProxyAuthResult> {
  const token = extractBearerToken(request);
  const requireAuth = env.EDGEGATE_REQUIRE_AUTH === "true";
  const envOpenRouterKey = env.OPENROUTER_API_KEY?.trim() || null;

  if (!token) {
    if (requireAuth || !envOpenRouterKey) {
      return {
        ok: false,
        response: errorResponse(
          "unauthorized",
          "Missing API key or Clerk JWT: provide Authorization Bearer token",
          401,
        ),
      };
    }

    const legacyTenantId = await resolveTenantId(request);
    const { rpmLimit, tpmLimit } = resolveRateLimits(env);
    const defaultTier = resolveDefaultPlanTier(env);
    const base = getPlanQuotas(defaultTier);
    return {
      ok: true,
      upstreamApiKey: envOpenRouterKey,
      auth: {
        mode: "legacy",
        tenantId: legacyTenantId,
        planTier: defaultTier,
        quotas: { ...base, rpmLimit, tpmLimit },
        clerkUserId: null,
        clerkOrgId: null,
        orgRole: null,
        apiKeyId: null,
      },
    };
  }

  if (isEdgeGateApiKeyFormat(token)) {
    if (!env.DB) {
      return {
        ok: false,
        response: errorResponse(
          "auth_unavailable",
          "D1 database binding is required to validate EdgeGate API keys",
          500,
        ),
      };
    }

    const validated = await authenticateApiKey(env.DB, token, ctx);
    if (!validated) {
      return {
        ok: false,
        response: errorResponse("invalid_api_key", "Invalid, expired, or revoked API key", 401),
      };
    }

    if (!envOpenRouterKey) {
      return {
        ok: false,
        response: errorResponse(
          "upstream_auth_missing",
          "OPENROUTER_API_KEY is not configured on the gateway",
          500,
        ),
      };
    }

    return {
      ok: true,
      upstreamApiKey: envOpenRouterKey,
      auth: {
        mode: "api_key",
        tenantId: validated.tenant.id,
        planTier: validated.quotas.tier,
        quotas: validated.quotas,
        clerkUserId: validated.tenant.clerkUserId,
        clerkOrgId: validated.tenant.clerkOrgId,
        orgRole: null,
        apiKeyId: validated.key.id,
      },
    };
  }

  if (isJwtFormat(token) && isClerkConfigured(env)) {
    let clerkAuth: ClerkAuthContext;
    try {
      clerkAuth = await verifyClerkJwt(token, env);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid Clerk JWT";
      return {
        ok: false,
        response: errorResponse("invalid_token", message, 401),
      };
    }

    if (!envOpenRouterKey) {
      return {
        ok: false,
        response: errorResponse(
          "upstream_auth_missing",
          "OPENROUTER_API_KEY is not configured on the gateway",
          500,
        ),
      };
    }

    const tenantId = deriveTenantIdFromClerk(clerkAuth);
    let quotas: PlanQuotas;
    if (env.DB) {
      const tenant = await getOrProvisionTenant(env.DB, env, clerkAuth);
      quotas = resolveEffectiveQuotas(tenant);
    } else {
      const tier = clerkAuth.planTier ?? resolveDefaultPlanTier(env);
      quotas = getPlanQuotas(tier);
    }

    return {
      ok: true,
      upstreamApiKey: envOpenRouterKey,
      auth: {
        mode: "clerk_jwt",
        tenantId,
        planTier: quotas.tier,
        quotas,
        clerkUserId: clerkAuth.userId,
        clerkOrgId: clerkAuth.orgId,
        orgRole: clerkAuth.orgRole,
        apiKeyId: null,
      },
    };
  }

  if (requireAuth) {
    return {
      ok: false,
      response: errorResponse(
        "invalid_api_key",
        "EdgeGate authentication required: provide an EdgeGate API key or Clerk JWT",
        401,
      ),
    };
  }

  const legacyTenantId = await resolveTenantId(request);
  const { rpmLimit, tpmLimit } = resolveRateLimits(env);
  const defaultTier = resolveDefaultPlanTier(env);
  const base = getPlanQuotas(defaultTier);

  return {
    ok: true,
    upstreamApiKey: envOpenRouterKey || token,
    auth: {
      mode: "legacy",
      tenantId: legacyTenantId,
      planTier: defaultTier,
      quotas: { ...base, rpmLimit, tpmLimit },
      clerkUserId: null,
      clerkOrgId: null,
      orgRole: null,
      apiKeyId: null,
    },
  };
}

export async function checkPlanQuota(
  db: D1Database | undefined,
  auth: ResolvedAuthContext,
): Promise<{ allowed: true; usage: QuotaUsageSummary } | { allowed: false; usage: QuotaUsageSummary; reason: "monthly_requests_exceeded" | "monthly_tokens_exceeded" }> {
  if (auth.mode === "legacy") {
    return {
      allowed: true,
      usage: {
        monthStartMs: 0,
        requestsUsed: 0,
        tokensUsed: 0,
        requestsLimit: auth.quotas.monthlyRequestQuota,
        tokensLimit: auth.quotas.monthlyTokenQuota,
        requestsRemaining: auth.quotas.monthlyRequestQuota,
        tokensRemaining: auth.quotas.monthlyTokenQuota,
      },
    };
  }
  const usage = await getMonthlyQuotaUsage(db, auth.tenantId, auth.quotas);
  if (usage.requestsUsed >= auth.quotas.monthlyRequestQuota) {
    return { allowed: false, usage, reason: "monthly_requests_exceeded" };
  }
  if (usage.tokensUsed >= auth.quotas.monthlyTokenQuota) {
    return { allowed: false, usage, reason: "monthly_tokens_exceeded" };
  }
  return { allowed: true, usage };
}

async function requireClerkSession(
  request: Request,
  env: WorkerEnv,
): Promise<{ ok: true; clerk: ClerkAuthContext } | { ok: false; response: Response }> {
  const token = extractBearerToken(request);
  if (!token) {
    return {
      ok: false,
      response: errorResponse("unauthorized", "Missing Clerk Bearer JWT", 401),
    };
  }
  if (!isClerkConfigured(env)) {
    return {
      ok: false,
      response: errorResponse(
        "clerk_not_configured",
        "Clerk verification is not configured on this Worker",
        500,
      ),
    };
  }
  try {
    const clerk = await verifyClerkJwt(token, env);
    return { ok: true, clerk };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid Clerk JWT";
    return {
      ok: false,
      response: errorResponse("invalid_token", message, 401),
    };
  }
}

export async function handleAuthRoutes(
  request: Request,
  env: WorkerEnv,
  pathname: string,
): Promise<Response | null> {
  if (
    pathname !== "/v1/auth/me" &&
    pathname !== "/v1/api-keys" &&
    !pathname.startsWith("/v1/api-keys/") &&
    pathname !== "/v1/billing/plan"
  ) {
    return null;
  }

  const session = await requireClerkSession(request, env);
  if (!session.ok) {
    return session.response;
  }
  if (!env.DB) {
    return errorResponse("auth_unavailable", "D1 database binding is required", 500);
  }

  const { clerk } = session;
  const tenant = await getOrProvisionTenant(env.DB, env, clerk);
  const quotas = resolveEffectiveQuotas(tenant);

  if (pathname === "/v1/auth/me") {
    if (request.method !== "GET") {
      return errorResponse("method_not_allowed", `Method ${request.method} not allowed`, 405, {
        Allow: "GET",
      });
    }
    const usage = await getMonthlyQuotaUsage(env.DB, tenant.id, quotas);
    return Response.json({
      userId: clerk.userId,
      orgId: clerk.orgId,
      orgRole: clerk.orgRole,
      orgSlug: clerk.orgSlug,
      tenantId: tenant.id,
      planTier: quotas.tier,
      quotas,
      usage,
    });
  }

  if (pathname === "/v1/billing/plan") {
    if (request.method === "GET") {
      const usage = await getMonthlyQuotaUsage(env.DB, tenant.id, quotas);
      return Response.json({
        tenantId: tenant.id,
        planTier: quotas.tier,
        quotas,
        usage,
      });
    }

    if (request.method === "PATCH" || request.method === "POST") {
      if (!isOrgAdmin(clerk)) {
        return errorResponse(
          "forbidden",
          "Organization admin role required to update plan tier",
          403,
        );
      }

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return errorResponse("invalid_json", "Request body must be valid JSON", 400);
      }

      if (!isPlanTier(body.planTier)) {
        return errorResponse(
          "invalid_request",
          "planTier must be one of: free, pro, enterprise",
          400,
        );
      }

      const updated = await updateTenantPlan(env.DB, tenant.id, body.planTier, {
        rpmLimit: typeof body.rpmLimit === "number" ? body.rpmLimit : undefined,
        tpmLimit: typeof body.tpmLimit === "number" ? body.tpmLimit : undefined,
        monthlyRequestQuota:
          typeof body.monthlyRequestQuota === "number" ? body.monthlyRequestQuota : undefined,
        monthlyTokenQuota:
          typeof body.monthlyTokenQuota === "number" ? body.monthlyTokenQuota : undefined,
      });

      if (!updated) {
        return errorResponse("not_found", "Tenant not found", 404);
      }
      const updatedQuotas = resolveEffectiveQuotas(updated);
      return Response.json({
        tenantId: updated.id,
        planTier: updatedQuotas.tier,
        quotas: updatedQuotas,
      });
    }

    return errorResponse("method_not_allowed", `Method ${request.method} not allowed`, 405, {
      Allow: "GET, PATCH, POST",
    });
  }

  if (pathname === "/v1/api-keys") {
    if (request.method === "GET") {
      const keys = await listApiKeys(env.DB, tenant.id);
      return Response.json({ tenantId: tenant.id, keys });
    }

    if (request.method === "POST") {
      if (!isOrgAdmin(clerk)) {
        return errorResponse(
          "forbidden",
          "Organization admin role required to issue API keys",
          403,
        );
      }

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return errorResponse("invalid_json", "Request body must be valid JSON", 400);
      }

      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) {
        return errorResponse("invalid_request", "API key 'name' is required", 400);
      }

      const scopes = Array.isArray(body.scopes)
        ? body.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : undefined;
      const expiresAt =
        typeof body.expiresAt === "number" && Number.isFinite(body.expiresAt)
          ? body.expiresAt
          : null;
      const planTier = isPlanTier(body.planTier) ? body.planTier : null;

      const issued = await issueApiKey(env.DB, env, clerk, {
        name,
        scopes,
        expiresAt,
        planTier,
      });

      if (!issued.ok) {
        return errorResponse(issued.code, issued.message, issued.status);
      }

      return Response.json(
        {
          apiKey: issued.apiKey,
          key: issued.key,
        },
        { status: 201 },
      );
    }

    return errorResponse("method_not_allowed", `Method ${request.method} not allowed`, 405, {
      Allow: "GET, POST",
    });
  }

  // DELETE /v1/api-keys/:id
  const keyId = pathname.slice("/v1/api-keys/".length).trim();
  if (!keyId || keyId.includes("/")) {
    return errorResponse("not_found", `Route ${pathname} not found`, 404);
  }
  if (request.method !== "DELETE") {
    return errorResponse("method_not_allowed", `Method ${request.method} not allowed`, 405, {
      Allow: "DELETE",
    });
  }
  if (!isOrgAdmin(clerk)) {
    return errorResponse(
      "forbidden",
      "Organization admin role required to revoke API keys",
      403,
    );
  }

  const revoked = await revokeApiKey(env.DB, tenant.id, keyId);
  if (!revoked) {
    return errorResponse("not_found", `API key '${keyId}' not found or already revoked`, 404);
  }
  return Response.json({ revoked: true, id: keyId });
}
