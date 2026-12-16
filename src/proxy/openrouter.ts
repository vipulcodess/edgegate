import type {
  AttemptTelemetry,
  CacheStatus,
  ChatCompletionRequest,
  ErrorPayload,
  PiiRedactionSummary,
  PromptInjectionSummary,
  QuotaUsageSummary,
  RateLimitResult,
  ResolvedAuthContext,
  RoutingTelemetry,
  TokenUsage,
  WorkerEnv,
} from "../types";
import {
  applyQuotaHeaders,
  authenticateProxyRequest,
  checkPlanQuota,
} from "../auth/middleware";
import {
  applyPiiHeaders,
  createNoopPiiSummary,
  isPiiRedactionEnabled,
  redactChatCompletionRequest,
} from "../guardrails/pii";
import {
  applyPromptInjectionHeaders,
  evaluatePromptInjection,
} from "../guardrails/prompt-injection";
import {
  applyCacheHeaders,
  computePromptCacheKey,
  getCachedChatResponse,
  putCachedChatResponse,
  resolveCacheTtlSeconds,
  shouldBypassCache,
} from "../cache/kv-cache";
import {
  createSseUsageTap,
  estimateCostUsd,
  extractUsageFromBody,
  scheduleRequestLog,
} from "../logging/d1-logger";
import { getEffectiveTenantPolicy } from "../policies/service";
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

interface CacheContext {
  status: CacheStatus;
  key?: string;
  hash?: string;
  ttlSeconds?: number;
}

function buildProxyHeaders(
  requestId: string,
  contentType: string,
  telemetry: RoutingTelemetry,
  rateLimit: RateLimitResult | null,
  cache?: CacheContext,
  piiSummary?: PiiRedactionSummary,
  injectionSummary?: PromptInjectionSummary,
  auth?: ResolvedAuthContext,
  quotaUsage?: QuotaUsageSummary | null,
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
  if (cache) {
    applyCacheHeaders(headers, cache.status, cache.hash, cache.ttlSeconds);
  }
  if (piiSummary) {
    applyPiiHeaders(headers, piiSummary);
  }
  if (injectionSummary) {
    applyPromptInjectionHeaders(headers, injectionSummary);
  }
  if (auth) {
    applyQuotaHeaders(headers, auth, quotaUsage);
  }
  return headers;
}

function buildErrorHeaders(
  requestId: string,
  telemetry: RoutingTelemetry | null,
  rateLimit: RateLimitResult | null,
  piiSummary?: PiiRedactionSummary | null,
  injectionSummary?: PromptInjectionSummary | null,
  auth?: ResolvedAuthContext | null,
  quotaUsage?: QuotaUsageSummary | null,
): Headers {
  const headers = new Headers({ "X-EdgeGate-Request-Id": requestId });
  if (telemetry) {
    applyTelemetryHeaders(headers, telemetry);
  }
  if (rateLimit) {
    applyRateLimitHeaders(headers, rateLimit);
  }
  if (piiSummary) {
    applyPiiHeaders(headers, piiSummary);
  }
  if (injectionSummary) {
    applyPromptInjectionHeaders(headers, injectionSummary);
  }
  if (auth) {
    applyQuotaHeaders(headers, auth, quotaUsage);
  }
  return headers;
}

function createSsePassthroughResponse(
  upstreamBody: ReadableStream<Uint8Array>,
  status: number,
  requestId: string,
  telemetry: RoutingTelemetry,
  rateLimit: RateLimitResult | null,
  cache: CacheContext,
  onUsage?: (usage: TokenUsage) => Promise<void>,
  piiSummary?: PiiRedactionSummary,
  injectionSummary?: PromptInjectionSummary,
  auth?: ResolvedAuthContext,
  quotaUsage?: QuotaUsageSummary | null,
): Response {
  const tap = onUsage
    ? createSseUsageTap(onUsage)
    : new TransformStream<Uint8Array, Uint8Array>();
  const stream = upstreamBody.pipeThrough(tap);
  const headers = buildProxyHeaders(
    requestId,
    "text/event-stream; charset=utf-8",
    telemetry,
    rateLimit,
    cache,
    piiSummary,
    injectionSummary,
    auth,
    quotaUsage,
  );
  headers.set("Cache-Control", "no-cache, no-transform");
  headers.set("Connection", "keep-alive");
  headers.set("X-Accel-Buffering", "no");

  return new Response(stream, { status, headers });
}

export async function handleChatCompletions(
  request: Request,
  env: WorkerEnv,
  ctx?: ExecutionContext,
): Promise<Response> {
  const authResult = await authenticateProxyRequest(request, env, ctx);
  if (!authResult.ok) {
    return authResult.response;
  }

  const parsed = await parseAndValidateChatRequest(request);
  if (!parsed.ok) {
    return parsed.response;
  }

  const requestStart = Date.now();
  const requestId = crypto.randomUUID();
  const { auth, upstreamApiKey: apiKey } = authResult;
  const tenantId = auth.tenantId;
  const primaryModel = parsed.data.model.trim();
  const isStreaming = parsed.data.stream === true;

  const quotaCheck = await checkPlanQuota(env.DB, auth);
  if (!quotaCheck.allowed) {
    await scheduleRequestLog(
      env.DB,
      {
        id: requestId,
        createdAt: requestStart,
        tenantId,
        primaryModel,
        model: primaryModel,
        cacheStatus: "BYPASS",
        status: 429,
        latencyMs: Date.now() - requestStart,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costSavedUsd: 0,
        fallbackUsed: false,
        totalAttempts: 0,
        isStreaming,
        errorCode: "quota_exceeded",
      },
      ctx,
    );
    const quotaHeaders = buildErrorHeaders(
      requestId,
      null,
      null,
      null,
      null,
      auth,
      quotaCheck.usage,
    );
    const reasonText =
      quotaCheck.reason === "monthly_tokens_exceeded"
        ? "monthly token quota"
        : "monthly request quota";
    return jsonError(
      "quota_exceeded",
      `Plan '${auth.planTier}' ${reasonText} exceeded`,
      429,
      quotaHeaders,
    );
  }

  const tenantPolicy = await getEffectiveTenantPolicy(env, tenantId);
  const effectiveRpmLimit = tenantPolicy.isDefault ? auth.quotas.rpmLimit : tenantPolicy.rpmLimit;
  const effectiveTpmLimit = tenantPolicy.isDefault ? auth.quotas.tpmLimit : tenantPolicy.tpmLimit;

  const rateLimit = await checkTenantRateLimit(request, env, parsed.data, {
    tenantId,
    rpmLimit: effectiveRpmLimit,
    tpmLimit: effectiveTpmLimit,
  });
  if (rateLimit && !rateLimit.allowed) {
    await scheduleRequestLog(
      env.DB,
      {
        id: requestId,
        createdAt: requestStart,
        tenantId,
        primaryModel,
        model: primaryModel,
        cacheStatus: "BYPASS",
        status: 429,
        latencyMs: Date.now() - requestStart,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costSavedUsd: 0,
        fallbackUsed: false,
        totalAttempts: 0,
        isStreaming,
        errorCode: "rate_limit_exceeded",
      },
      ctx,
    );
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

  const piiResult = isPiiRedactionEnabled(request, env, tenantPolicy.piiRedactionEnabled)
    ? redactChatCompletionRequest(parsed.data)
    : { payload: parsed.data, summary: createNoopPiiSummary() };
  const sanitizedRequest = piiResult.payload;
  const piiSummary = piiResult.summary;

  const injectionSummary = await evaluatePromptInjection(
    request,
    sanitizedRequest,
    env,
    apiKey,
    {
      mode: tenantPolicy.promptInjectionMode,
      threshold: tenantPolicy.promptInjectionThreshold,
    },
  );
  if (injectionSummary.action === "blocked") {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "prompt_injection_blocked",
        requestId,
        tenantId,
        score: injectionSummary.score,
        categories: injectionSummary.categories,
      }),
    );
    await scheduleRequestLog(
      env.DB,
      {
        id: requestId,
        createdAt: requestStart,
        tenantId,
        primaryModel,
        model: primaryModel,
        cacheStatus: "BYPASS",
        status: 403,
        latencyMs: Date.now() - requestStart,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costSavedUsd: 0,
        fallbackUsed: false,
        totalAttempts: 0,
        isStreaming,
        errorCode: "prompt_injection_detected",
      },
      ctx,
    );
    const blockedHeaders = buildErrorHeaders(
      requestId,
      null,
      rateLimit,
      piiSummary,
      injectionSummary,
    );
    return jsonError(
      "prompt_injection_detected",
      `Request blocked by prompt-injection guardrail (score=${injectionSummary.score.toFixed(2)}, categories=${injectionSummary.categories.join(",") || "classifier"})`,
      403,
      blockedHeaders,
    );
  }

  if (injectionSummary.action === "warned") {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "prompt_injection_warned",
        requestId,
        tenantId,
        score: injectionSummary.score,
        categories: injectionSummary.categories,
      }),
    );
  }

  const ttlSeconds = resolveCacheTtlSeconds(request, env);
  const bypassCache = shouldBypassCache(request, sanitizedRequest, env, ttlSeconds);
  let cacheContext: CacheContext = { status: "BYPASS" };

  if (!bypassCache && env.CACHE_KV) {
    const { key, hash } = await computePromptCacheKey(sanitizedRequest, tenantId);
    const cached = await getCachedChatResponse(env.CACHE_KV, key);
    if (cached) {
      const hitHeaders = new Headers({
        "Content-Type": cached.contentType,
        "X-EdgeGate-Request-Id": requestId,
        "X-EdgeGate-Upstream": "cache",
        "X-EdgeGate-Model": cached.model,
      });
      if (rateLimit) {
        applyRateLimitHeaders(hitHeaders, rateLimit);
      }
      applyCacheHeaders(hitHeaders, "HIT", hash, cached.ttlSeconds);
      applyPiiHeaders(hitHeaders, piiSummary);
      applyPromptInjectionHeaders(hitHeaders, injectionSummary);
      applyQuotaHeaders(hitHeaders, auth, quotaCheck.usage);

      const usage = extractUsageFromBody(cached.body);
      const costSavedUsd = estimateCostUsd(cached.model, usage);
      await scheduleRequestLog(
        env.DB,
        {
          id: requestId,
          createdAt: requestStart,
          tenantId,
          primaryModel,
          model: cached.model,
          cacheStatus: "HIT",
          status: cached.status,
          latencyMs: Date.now() - requestStart,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          totalTokens: usage.totalTokens,
          costUsd: 0,
          costSavedUsd,
          fallbackUsed: false,
          totalAttempts: 0,
          isStreaming: false,
          errorCode: null,
        },
        ctx,
      );

      return new Response(cached.body, {
        status: cached.status,
        headers: hitHeaders,
      });
    }
    cacheContext = { status: "MISS", key, hash, ttlSeconds };
  }

  const baseUrl = (env.OPENROUTER_BASE_URL || DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, "");
  const upstreamUrl = `${baseUrl}/chat/completions`;
  const { fallback_models: requestFallbacks, ...forwardPayload } = sanitizedRequest;
  const modelChain = resolveModelChain(
    primaryModel,
    requestFallbacks,
    request.headers.get("X-EdgeGate-Fallback-Models"),
    env.FALLBACK_MODELS,
  );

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
      await scheduleRequestLog(
        env.DB,
        {
          id: requestId,
          createdAt: requestStart,
          tenantId,
          primaryModel,
          model,
          cacheStatus: cacheContext.status,
          status: 502,
          latencyMs: telemetry.totalLatencyMs,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          costSavedUsd: 0,
          fallbackUsed: telemetry.fallbackUsed,
          totalAttempts: telemetry.totalAttempts,
          isStreaming,
          errorCode: "upstream_error",
        },
        ctx,
      );
      const errorHeaders = buildErrorHeaders(
        requestId,
        telemetry,
        rateLimit,
        piiSummary,
        injectionSummary,
        auth,
        quotaCheck.usage,
      );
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
      await scheduleRequestLog(
        env.DB,
        {
          id: requestId,
          createdAt: requestStart,
          tenantId,
          primaryModel,
          model,
          cacheStatus: cacheContext.status,
          status: upstreamResponse.status,
          latencyMs: telemetry.totalLatencyMs,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          costSavedUsd: 0,
          fallbackUsed: telemetry.fallbackUsed,
          totalAttempts: telemetry.totalAttempts,
          isStreaming,
          errorCode: `upstream_${upstreamResponse.status}`,
        },
        ctx,
      );
      const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
      const headers = buildProxyHeaders(
        requestId,
        contentType,
        telemetry,
        rateLimit,
        undefined,
        piiSummary,
        injectionSummary,
        auth,
        quotaCheck.usage,
      );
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
      await scheduleRequestLog(
        env.DB,
        {
          id: requestId,
          createdAt: requestStart,
          tenantId,
          primaryModel,
          model,
          cacheStatus: cacheContext.status,
          status: 502,
          latencyMs: telemetry.totalLatencyMs,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          costSavedUsd: 0,
          fallbackUsed: telemetry.fallbackUsed,
          totalAttempts: telemetry.totalAttempts,
          isStreaming: true,
          errorCode: "empty_stream_body",
        },
        ctx,
      );
      const errorHeaders = buildErrorHeaders(
        requestId,
        telemetry,
        rateLimit,
        piiSummary,
        injectionSummary,
        auth,
        quotaCheck.usage,
      );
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
      const onStreamComplete = env.DB
        ? async (usage: TokenUsage): Promise<void> => {
            await scheduleRequestLog(
              env.DB,
              {
                id: requestId,
                createdAt: requestStart,
                tenantId,
                primaryModel,
                model,
                cacheStatus: cacheContext.status,
                status: upstreamResponse.status,
                latencyMs: Date.now() - requestStart,
                promptTokens: usage.promptTokens,
                completionTokens: usage.completionTokens,
                totalTokens: usage.totalTokens,
                costUsd: estimateCostUsd(model, usage),
                costSavedUsd: 0,
                fallbackUsed: telemetry.fallbackUsed,
                totalAttempts: telemetry.totalAttempts,
                isStreaming: true,
                errorCode: null,
              },
              ctx,
            );
          }
        : undefined;

      return createSsePassthroughResponse(
        upstreamResponse.body!,
        upstreamResponse.status,
        requestId,
        telemetry,
        rateLimit,
        cacheContext,
        onStreamComplete,
        piiSummary,
        injectionSummary,
        auth,
        quotaCheck.usage,
      );
    }

    const contentType = upstreamResponse.headers.get("Content-Type") || "application/json";
    const headers = buildProxyHeaders(
      requestId,
      contentType,
      telemetry,
      rateLimit,
      cacheContext,
      piiSummary,
      injectionSummary,
      auth,
      quotaCheck.usage,
    );
    const responseBodyText = await upstreamResponse.text();

    if (!bypassCache && env.CACHE_KV && cacheContext.key) {
      await putCachedChatResponse(env.CACHE_KV, cacheContext.key, {
        body: responseBodyText,
        status: upstreamResponse.status,
        contentType,
        model,
        cachedAt: Date.now(),
        ttlSeconds,
      });
    }

    const usage = extractUsageFromBody(responseBodyText);
    await scheduleRequestLog(
      env.DB,
      {
        id: requestId,
        createdAt: requestStart,
        tenantId,
        primaryModel,
        model,
        cacheStatus: cacheContext.status,
        status: upstreamResponse.status,
        latencyMs: Date.now() - requestStart,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        costUsd: estimateCostUsd(model, usage),
        costSavedUsd: 0,
        fallbackUsed: telemetry.fallbackUsed,
        totalAttempts: telemetry.totalAttempts,
        isStreaming: false,
        errorCode: null,
      },
      ctx,
    );

    return new Response(responseBodyText, {
      status: upstreamResponse.status,
      headers,
    });
  }

  return jsonError(
    "upstream_error",
    "All upstream model attempts failed",
    502,
    buildErrorHeaders(requestId, null, rateLimit, piiSummary, injectionSummary),
  );
}
