import { handleAnalyticsRoutes } from "./analytics/routes";
import { handleAuthRoutes } from "./auth/middleware";
import { handlePolicyRoutes } from "./policies/routes";
import { handleChatCompletions, jsonError } from "./proxy/openrouter";
import { RateLimiterDO } from "./ratelimit/rate-limiter-do";
import type {
  ErrorPayload,
  HealthPayload,
  ServiceInfoPayload,
  WorkerEnv,
} from "./types";

export { RateLimiterDO };
export type { ErrorPayload, HealthPayload, ServiceInfoPayload, WorkerEnv };

function handleGetRoot(env: WorkerEnv): Response {
  const payload: ServiceInfoPayload = {
    name: env.SERVICE_NAME || "edgegate",
    version: "0.1.0",
    status: "ok",
    endpoints: ["/health", "/v1/chat/completions"],
  };
  return Response.json(payload, { status: 200 });
}

function handleGetHealth(env: WorkerEnv): Response {
  const payload: HealthPayload = {
    status: "ok",
    service: env.SERVICE_NAME || "edgegate",
    environment: env.ENVIRONMENT || "development",
    timestamp: new Date().toISOString(),
  };
  return Response.json(payload, { status: 200 });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;

    try {
      if (pathname === "/" || pathname === "/health") {
        if (request.method !== "GET") {
          return jsonError("method_not_allowed", `Method ${request.method} not allowed`, 405, {
            Allow: "GET",
          });
        }
        return pathname === "/health" ? handleGetHealth(env) : handleGetRoot(env);
      }

      const authResponse = await handleAuthRoutes(request, env, pathname);
      if (authResponse) {
        return authResponse;
      }

      const analyticsResponse = await handleAnalyticsRoutes(request, env, pathname, ctx);
      if (analyticsResponse) {
        return analyticsResponse;
      }

      const policyResponse = await handlePolicyRoutes(request, env, pathname, ctx);
      if (policyResponse) {
        return policyResponse;
      }

      if (pathname === "/v1/chat/completions") {
        if (request.method !== "POST") {
          return jsonError("method_not_allowed", `Method ${request.method} not allowed`, 405, {
            Allow: "POST",
          });
        }
        return await handleChatCompletions(request, env, ctx);
      }

      return jsonError("not_found", `Route ${pathname} not found`, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(
        JSON.stringify({
          level: "error",
          message: "unhandled_worker_error",
          method: request.method,
          path: pathname,
          error: message,
        }),
      );
      return jsonError("internal_error", "Internal server error", 500);
    }
  },
} satisfies ExportedHandler<WorkerEnv>;
