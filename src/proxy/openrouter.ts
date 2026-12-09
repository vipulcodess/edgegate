import type {
  AttemptTelemetry,
  ChatCompletionRequest,
  ErrorPayload,
  RateLimitResult,
  RoutingTelemetry,
  WorkerEnv,
} from "../types";
import { applyRateLimitHeaders, checkTenantRateLimit } from "../ratelimit/limiter";
import {
  applyTelemetryHeaders,
  buildRoutingTelemetry,
  isRetryableStatus,
  logRoutingTelemetry,
  resolveModelChain,
} from "./fallback";

const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export function jsonError(
  code: string,
  message: string,
  status: number,
  headers?: HeadersInit,
): Response {
  const payload: ErrorPayload = { error: { code, message } };
  return Response.json(payload, { status, headers });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveUpstreamApiKey(request: Request, env: WorkerEnv): string | null {
  const envKey = env.OPENROUTER_API_KEY?.trim();
  if (envKey) {
    return envKey;
  }

  const authHeader = request.headers.get("Authorization");
  if (!authHeader) {
    return null;
  }

  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

async function parseAndValidateChatRequest(
  request: Request,
): Promise<{ ok: true; data: ChatCompletionRequest } | { ok: false; response: Response }> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: jsonError("invalid_json", "Request body must be valid JSON", 400),
    };
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      response: jsonError("invalid_request", "Request body must be a JSON object", 400),
    };
  }

  if (typeof raw.model !== "string" || raw.model.trim().length === 0) {
    return {
      ok: false,
      response: jsonError("invalid_request", "Field 'model' must be a non-empty string", 400),
    };
  }

  if (!Array.isArray(raw.messages) || raw.messages.length === 0) {
    return {
      ok: false,
      response: jsonError("invalid_request", "Field 'messages' must be a non-empty array", 400),
    };
  }

  for (const message of raw.messages) {
    if (!isPlainObject(message) || typeof message.role !== "string" || message.role.trim().length === 0) {
      return {
        ok: false,
        response: jsonError(
          "invalid_request",
          "Each item in 'messages' must be an object with a non-empty 'role' string",
          400,
        ),
      };
    }
  }

  if (raw.stream !== undefined && typeof raw.stream !== "boolean") {
    return {
      ok: false,
      response: jsonError("invalid_request", "Field 'stream' must be a boolean", 400),
    };
  }

  if (raw.fallback_models !== undefined) {
    if (
      !Array.isArray(raw.fallback_models) ||
      raw.fallback_models.some((item) => typeof item !== "string" || item.trim().length === 0)
    ) {
      return {
        ok: false,
        response: jsonError(
          "invalid_request",
          "Field 'fallback_models' must be an array of non-empty strings",
          400,
        ),
      };
    }
  }

  return { ok: true, data: raw as ChatCompletionRequest };
}

function buildUpstreamHeaders(
  request: Request,
  env: WorkerEnv,
  apiKey: string,
  isStreaming: boolean,
): Headers {
  const headers = new Headers({
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    "X-Title": request.headers.get("X-Title") || env.SERVICE_NAME || "edgegate",
  });

  const referer = request.headers.get("HTTP-Referer");
  if (referer) {
    headers.set("HTTP-Referer", referer);
  }

  if (isStreaming) {
    headers.set("Accept", "text/event-stream");
  }

  return headers;
}

function buildProxyHeaders(
  requestId: string,
  contentType: string,
  telemetry: RoutingTelemetry,
  rateLimit: RateLimitResult | null,
): Headers {
  const headers = new Headers({
    "Content-Type": contentType,
    "X-EdgeGate-Request-Id": requestId,
    "X-EdgeGate-Upstream": "openrouter",
  });
  applyTelemetryHeaders(headers, telemetry);
  if (rateLimit) {
    applyRateLimitHeaders(headers, rateLimit);
  }
  return headers;
}

function buildErrorHeaders(
  requestId: string,
  telemetry: RoutingTelemetry | null,
  rateLimit: RateLimitResult | null,
): Headers {
  const headers = new Headers({ "X-EdgeGate-Request-Id": requestId });
  if (telemetry) {
    applyTelemetryHeaders(headers, telemetry);
  }
  if (rateLimit) {
    applyRateLimitHeaders(headers, rateLimit);
  }
  return headers;
}

function createSsePassthroughResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  status: number,
  requestId: string,
  telemetry: RoutingTelemetry,
  rateLimit: RateLimitResult | null,
): Response {
  const stream = upstreamBody.pipeThrough(new TransformStream<Uint8Array, Uint8Array>());
  const headers = buildProxyHeaders(
    requestId,
    "text/event-stream; charset=utf-8",
    telemetry,
    rateLimit,
  );
  headers.set("Cache-Control", "no-cache, no-transform");
  headers.set("Connection", "keep-alive");
  headers.set("X-Accel-Buffering", "no");

  return new Response(stream, { status, headers });
}

export async function handleChatCompletions(request: Request, env: WorkerEnv): Promise<Response> {
  const apiKey = resolveUpstreamApiKey(request, env);
  if (!apiKey) {
    return jsonError(
      "unauthorized",
      "Missing OpenRouter API key: provide Authorization Bearer token or configure OPENROUTER_API_KEY",
      401,
    );
  }

  const parsed = await parseAndValidateChatRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const requestId = crypto.randomUUID();
  const rateLimit = await checkTenantRateLimit(request, env, parsed.data);
  if (rateLimit && !rateLimit.allowed) {
    const rateLimitHeaders = buildErrorHeaders(requestId, null, rateLimit);
    const limitKind =
      rateLimit.reason === "tpm_exceeded" ? "tokens per minute (TPM)" : "requests per minute (RPM)";
    return jsonError(
      "rate_limit_exceeded",
      `Rate limit exceeded for ${limitKind}. Retry after ${rateLimit.retryAfterSeconds}s`,
      429,
      rateLimitHeaders,
    );
  }

  const isStreaming = parsed.data.stream === true;
  const baseUrl = (env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, "");
  const upstreamUrl = `${baseUrl}/chat/completions`;
  const { fallback_models: requestFallbacks, ...forwardPayload } = parsed.data;
  const primaryModel = parsed.data.model.trim();
  const modelChain = resolveModelChain(
    primaryModel,
    requestFallbacks,
    request.headers.get("X-EdgeGate-Fallback-Models"),
    env.FALLBACK_MODELS,
  );

  const requestStart = Date.now();
  const attempts: AttemptTelemetry[] = [];

  for (let index = 0; index < modelChain.length; index++) {
    const model = modelChain[index]!;
    const attemptNumber = index + 1;
    const hasMoreFallbacks = index < modelChain.length - 1;
    const attemptStart = Date.now();

    let upstreamResponse: Response;
    try {
      upstreamResponse = await fetch(upstreamUrl, {
        method: "POST",
        headers: buildUpstreamHeaders(request, env, apiKey, isStreaming),
        body: JSON.stringify({ ...forwardPayload, model }),
        signal: request.signal,
      });
    } catch (error) {
      const latencyMs = Date.now() - attemptStart;
      const message = error instanceof Error ? error.message : "Failed to reach upstream provider";
      attempts.push({
        attempt: attemptNumber,
        model,
        status: null,
        latencyMs,
        outcome: "network_error",
        error: message,
      });
      console.error(
        JSON.stringify({
          level: "error",
          message: "openrouter_fetch_failed",
          requestId,
          model,
          attempt: attemptNumber,
          error: message,
        }),
      );

      if (!request.signal.aborted && hasMoreFallbacks) {
        continue;
      }

      const telemetry = buildRoutingTelemetry(
        requestId,
        primaryModel,
        model,
        attempts,
        Date.now() - requestStart,
      );
      logRoutingTelemetry(telemetry);
      const errorHeaders = buildErrorHeaders(requestId, telemetry, rateLimit);
      return jsonError("upstream_error", "Failed to reach OpenRouter upstream", 502, errorHeaders);
    }

    const latencyMs = Date.now() - attemptStart;

    if (!upstreamResponse.ok) {
      const retryable = isRetryableStatus(upstreamResponse.status);
      attempts.push({
        attempt: attemptNumber,
        model,
        status: upstreamResponse.status,
        latencyMs,
        outcome: retryable ? "retryable_error" : "non_retryable_error",
      });

      if (retryable && hasMoreFallbacks) {
        await upstreamResponse.body?.cancel().catch(() => {});
        continue;
      }

      const telemetry = buildRoutingTelemetry(
        requestId,
        primaryModel,
        model,
        attempts,
        Date.now() - requestStart,
      );
      logRoutingTelemetry(telemetry);
      const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
      const headers = buildProxyHeaders(requestId, contentType, telemetry, rateLimit);
      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        headers,
      });
    }

    if (isStreaming && !upstreamResponse.body) {
      attempts.push({
        attempt: attemptNumber,
        model,
        status: upstreamResponse.status,
        latencyMs,
        outcome: "retryable_error",
        error: "OpenRouter returned an empty stream body",
      });

      if (hasMoreFallbacks) {
        continue;
      }

      const telemetry = buildRoutingTelemetry(
        requestId,
        primaryModel,
        model,
        attempts,
        Date.now() - requestStart,
      );
      logRoutingTelemetry(telemetry);
      const errorHeaders = buildErrorHeaders(requestId, telemetry, rateLimit);
      return jsonError("upstream_error", "OpenRouter returned an empty stream body", 502, errorHeaders);
    }

    attempts.push({
      attempt: attemptNumber,
      model,
      status: upstreamResponse.status,
      latencyMs,
      outcome: "success",
    });

    const telemetry = buildRoutingTelemetry(
      requestId,
      primaryModel,
      model,
      attempts,
      Date.now() - requestStart,
    );
    logRoutingTelemetry(telemetry);

    if (isStreaming) {
      return createSsePassthroughResponse(
        upstreamResponse.body!,
        upstreamResponse.status,
        requestId,
        telemetry,
        rateLimit,
      );
    }

    const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
    const headers = buildProxyHeaders(requestId, contentType, telemetry, rateLimit);
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers,
    });
  }

  return jsonError(
    "upstream_error",
    "All upstream model attempts failed",
    502,
    buildErrorHeaders(requestId, null, rateLimit),
  );
}
