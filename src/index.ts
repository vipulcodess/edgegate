export interface HealthPayload {
  status: "ok";
  service: string;
  environment: string;
  timestamp: string;
}

export interface ServiceInfoPayload {
  name: string;
  version: string;
  status: "ok";
  endpoints: string[];
}

export interface ErrorPayload {
  error: {
    code: string;
    message: string;
  };
}

function jsonError(code: string, message: string, status: number, headers?: HeadersInit): Response {
  const payload: ErrorPayload = { error: { code, message } };
  return Response.json(payload, { status, headers });
}

function handleGetRoot(env: Env): Response {
  const payload: ServiceInfoPayload = {
    name: env.SERVICE_NAME || "edgegate",
    version: "0.1.0",
    status: "ok",
    endpoints: ["/health"],
  };
  return Response.json(payload, { status: 200 });
}

function handleGetHealth(env: Env): Response {
  const payload: HealthPayload = {
    status: "ok",
    service: env.SERVICE_NAME || "edgegate",
    environment: env.ENVIRONMENT || "development",
    timestamp: new Date().toISOString(),
  };
  return Response.json(payload, { status: 200 });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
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
} satisfies ExportedHandler<Env>;
