import { authenticateApiKey, getOrProvisionTenant, isEdgeGateApiKeyFormat } from "../auth/api-keys";
import {
  extractBearerToken,
  isClerkConfigured,
  isJwtFormat,
  verifyClerkJwt,
} from "../auth/clerk";
import type { WorkerEnv } from "../types";
import {
  getEffectiveTenantPolicy,
  resetTenantPolicy,
  upsertTenantPolicy,
  validatePolicyUpdate,
} from "./service";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

function policyJson(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(CORS_HEADERS);
  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, key) => headers.set(key, value));
  }
  return Response.json(payload, { status, headers });
}

function policyError(
  code: string,
  message: string,
  status: number,
  extraHeaders?: HeadersInit,
): Response {
  return policyJson({ error: { code, message } }, status, extraHeaders);
}

async function resolvePolicyTenant(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContext,
): Promise<{ ok: true; tenantId: string } | { ok: false; response: Response }> {
  const token = extractBearerToken(request);
  const requireAuth = env.EDGEGATE_REQUIRE_AUTH === "true";

  if (!token) {
    if (requireAuth) {
      return {
        ok: false,
        response: policyError(
          "unauthorized",
          "Authorization Bearer token required for policy management",
          401,
        ),
      };
    }
    const url = new URL(request.url);
    const requestedTenant = url.searchParams.get("tenantId")?.trim() || "default";
    return { ok: true, tenantId: requestedTenant };
  }

  if (!env.DB) {
    return {
      ok: false,
      response: policyError("policies_unavailable", "D1 database binding is required", 500),
    };
  }

  if (isEdgeGateApiKeyFormat(token)) {
    const validated = await authenticateApiKey(env.DB, token, ctx);
    if (!validated) {
      return {
        ok: false,
        response: policyError("invalid_api_key", "Invalid, expired, or revoked API key", 401),
      };
    }
    return { ok: true, tenantId: validated.tenant.id };
  }

  if (isJwtFormat(token) && isClerkConfigured(env)) {
    const clerk = await verifyClerkJwt(token, env);
    if (!clerk) {
      return {
        ok: false,
        response: policyError("invalid_token", "Invalid or expired Clerk session token", 401),
      };
    }
    const tenant = await getOrProvisionTenant(env.DB, env, clerk);
    return { ok: true, tenantId: tenant.id };
  }

  return {
    ok: false,
    response: policyError("unauthorized", "Invalid bearer token", 401),
  };
}

/**
 * Handles `/v1/policies` routes for reading and syncing guardrail & rate-limit policies.
 * Returns `null` if the pathname is not a policy route.
 */
export async function handlePolicyRoutes(
  request: Request,
  env: WorkerEnv,
  pathname: string,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  if (pathname !== "/v1/policies" && !pathname.startsWith("/v1/policies/")) {
    return null;
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (pathname !== "/v1/policies") {
    return policyError("not_found", `Route ${pathname} not found`, 404);
  }

  if (!env.DB) {
    return policyError("policies_unavailable", "D1 database binding is required", 500);
  }

  const auth = await resolvePolicyTenant(request, env, ctx);
  if (!auth.ok) {
    return auth.response;
  }

  if (request.method === "GET") {
    const policy = await getEffectiveTenantPolicy(env, auth.tenantId);
    return policyJson(policy, 200);
  }

  if (request.method === "PUT" || request.method === "PATCH") {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return policyError("invalid_json", "Request body must be valid JSON", 400);
    }

    const validation = validatePolicyUpdate(body);
    if (!validation.ok) {
      return policyError("invalid_policy", validation.message, 400);
    }

    const updated = await upsertTenantPolicy(env.DB, env, auth.tenantId, validation.value);
    return policyJson(updated, 200);
  }

  if (request.method === "DELETE") {
    const reset = await resetTenantPolicy(env.DB, env, auth.tenantId);
    return policyJson(reset, 200);
  }

  return policyError("method_not_allowed", `Method ${request.method} not allowed`, 405, {
    Allow: "GET, PUT, PATCH, DELETE, OPTIONS",
  });
}
