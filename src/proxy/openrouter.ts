import type { ChatCompletionRequest, ErrorPayload, WorkerEnv } from "../types";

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

function buildProxyHeaders(requestId: string, contentType: string): Headers {
  return new Headers({
    "Content-Type": contentType,
    "X-EdgeGate-Request-Id": requestId,
    "X-EdgeGate-Upstream": "openrouter",
  });
}

function createSsePassthroughResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  status: number,
  requestId: string,
): Response {
  const stream = upstreamBody.pipeThrough(new TransformStream<Uint8Array, Uint8Array>());
  const headers = buildProxyHeaders(requestId, "text/event-stream; charset=utf-8");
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
  const isStreaming = parsed.data.stream === true;
  const baseUrl = (env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, "");
  const upstreamUrl = `${baseUrl}/chat/completions`;

  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(upstreamUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(request, env, apiKey, isStreaming),
      body: JSON.stringify(parsed.data),
      signal: request.signal,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to reach upstream provider";
    console.error(
      JSON.stringify({
        level: "error",
        message: "openrouter_fetch_failed",
        requestId,
        model: parsed.data.model,
        error: message,
      }),
    );
    return jsonError("upstream_error", "Failed to reach OpenRouter upstream", 502, {
      "X-EdgeGate-Request-Id": requestId,
    });
  }

  if (!upstreamResponse.ok) {
    const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
    const headers = buildProxyHeaders(requestId, contentType);
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      headers,
    });
  }

  if (isStreaming) {
    if (!upstreamResponse.body) {
      return jsonError("upstream_error", "OpenRouter returned an empty stream body", 502, {
        "X-EdgeGate-Request-Id": requestId,
      });
    }
    return createSsePassthroughResponse(upstreamResponse.body, upstreamResponse.status, requestId);
  }

  const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
  const headers = buildProxyHeaders(requestId, contentType);
  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    headers,
  });
}
