import { authenticateApiKey, getOrProvisionTenant, isEdgeGateApiKeyFormat } from "../auth/api-keys";
import {
  extractBearerToken,
  isClerkConfigured,
  isJwtFormat,
  verifyClerkJwt,
} from "../auth/clerk";
import type { CacheStatus, WorkerEnv } from "../types";
import { parseAnalyticsWindow, queryAnalyticsOverview } from "./service";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

function analyticsJson(payload: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(CORS_HEADERS);
  if (extraHeaders) {
    new Headers(extraHeaders).forEach((value, key) => headers.set(key, value));
  }
  return Response.json(payload, { status, headers });
}

function analyticsError(
  code: string,
  message: string,
  status: number,
  extraHeaders?: HeadersInit,
): Response {
  return analyticsJson({ error: { code, message } }, status, extraHeaders);
}

function parseCacheStatus(raw: string | null): CacheStatus | null {
  if (raw === "HIT" || raw === "MISS" || raw === "BYPASS") {
    return raw;
  }
  return null;
}

async function resolveAnalyticsTenant(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContext,
): Promise<{ ok: true; tenantId: string | null } | { ok: false; response: Response }> {
  const token = extractBearerToken(request);
  const requireAuth = env.EDGEGATE_REQUIRE_AUTH === "true";

  if (!token) {
    if (requireAuth) {
      return {
        ok: false,
        response: analyticsError(
          "unauthorized",
          "Authorization Bearer token required for analytics",
          401,
        ),
      };
    }
    const url = new URL(request.url);
    const requestedTenant = url.searchParams.get("tenantId")?.trim() || null;
    return { ok: true, tenantId: requestedTenant };
  }

  if (!env.DB) {
    return {
      ok: false,
      response: analyticsError("analytics_unavailable", "D1 database binding is required", 500),
    };
  }

  if (isEdgeGateApiKeyFormat(token)) {
    const validated = await authenticateApiKey(env.DB, token, ctx);
    if (!validated) {
      return {
        ok: false,
        response: analyticsError("invalid_api_key", "Invalid, expired, or revoked API key", 401),
      };
    }
    return { ok: true, tenantId: validated.tenant.id };
  }

  if (isJwtFormat(token) && isClerkConfigured(env)) {
    const clerk = await verifyClerkJwt(token, env);
    if (!clerk) {
      return {
        ok: false,
        response: analyticsError("invalid_token", "Invalid or expired Clerk session token", 401),
      };
    }
    const tenant = await getOrProvisionTenant(env.DB, env, clerk);
    return { ok: true, tenantId: tenant.id };
  }

  return {
    ok: false,
    response: analyticsError("unauthorized", "Invalid bearer token", 401),
  };
}

/**
 * Handles `/v1/analytics/*` routes for the EdgeGate dashboard.
 * Returns `null` if the pathname is not an analytics route.
 */
export async function handleAnalyticsRoutes(
  request: Request,
  env: WorkerEnv,
  pathname: string,
  ctx?: ExecutionContext,
): Promise<Response | null> {
  if (pathname !== "/v1/analytics" && !pathname.startsWith("/v1/analytics/")) {
    return null;
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (pathname !== "/v1/analytics/overview" && pathname !== "/v1/analytics") {
    return analyticsError("not_found", `Route ${pathname} not found`, 404);
  }

  if (request.method !== "GET") {
    return analyticsError("method_not_allowed", `Method ${request.method} not allowed`, 405, {
      Allow: "GET, OPTIONS",
    });
  }

  if (!env.DB) {
    return analyticsError("analytics_unavailable", "D1 database binding is required", 500);
  }

  const auth = await resolveAnalyticsTenant(request, env, ctx);
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const window = parseAnalyticsWindow(url.searchParams.get("window"));
  const rawLimit = Number(url.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? rawLimit : 50;
  const cacheStatus = parseCacheStatus(url.searchParams.get("cacheStatus"));
  const model = url.searchParams.get("model")?.trim() || null;

  const overview = await queryAnalyticsOverview(env.DB, {
    tenantId: auth.tenantId,
    window,
    limit,
    cacheStatus,
    model,
  });

  return analyticsJson(overview, 200);
}
