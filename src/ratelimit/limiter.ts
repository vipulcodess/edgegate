import type { ChatCompletionRequest, RateLimitResult, WorkerEnv } from "../types";

const DEFAULT_RPM_LIMIT = 60;
const DEFAULT_TPM_LIMIT = 100_000;
const CHARS_PER_TOKEN_ESTIMATE = 4;
const DEFAULT_COMPLETION_TOKEN_RESERVE = 256;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveRateLimits(env: WorkerEnv): { rpmLimit: number; tpmLimit: number } {
  return {
    rpmLimit: parsePositiveInt(env.RATE_LIMIT_RPM, DEFAULT_RPM_LIMIT),
    tpmLimit: parsePositiveInt(env.RATE_LIMIT_TPM, DEFAULT_TPM_LIMIT),
  };
}

/**
 * Estimates total token consumption for a chat completion request using
 * ~4 characters per token for input messages plus reserved completion tokens.
 */
export function estimateRequestTokens(payload: ChatCompletionRequest): number {
  let charCount = 0;
  for (const message of payload.messages) {
    charCount += message.role.length;
    if (typeof message.content === "string") {
      charCount += message.content.length;
    } else if (message.content !== null && message.content !== undefined) {
      charCount += JSON.stringify(message.content).length;
    }
  }

  const promptTokens = Math.max(1, Math.ceil(charCount / CHARS_PER_TOKEN_ESTIMATE));
  const completionReserve =
    typeof payload.max_tokens === "number" && payload.max_tokens > 0
      ? Math.ceil(payload.max_tokens)
      : DEFAULT_COMPLETION_TOKEN_RESERVE;

  return promptTokens + completionReserve;
}

async function sha256HexPrefix(value: string, length = 16): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, length);
}

/**
 * Derives a deterministic per-tenant key for Durable Object routing.
 */
export async function resolveTenantId(request: Request): Promise<string> {
  const explicitTenant =
    request.headers.get("X-EdgeGate-Tenant-Id")?.trim() ||
    request.headers.get("X-Tenant-Id")?.trim();
  if (explicitTenant) {
    return `tenant:${explicitTenant}`;
  }

  const authHeader = request.headers.get("Authorization")?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    const token = match?.[1]?.trim();
    if (token) {
      const hash = await sha256HexPrefix(token);
      return `key:${hash}`;
    }
  }

  const clientIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (clientIp) {
    return `ip:${clientIp}`;
  }

  return "tenant:default";
}

export function applyRateLimitHeaders(headers: Headers, result: RateLimitResult): void {
  const resetEpochSeconds = Math.ceil((result.nowMs + result.resetRequestsMs) / 1000);
  const resetRequestsSeconds = Math.ceil(result.resetRequestsMs / 1000);
  const resetTokensSeconds = Math.ceil(result.resetTokensMs / 1000);

  headers.set("X-RateLimit-Limit", String(result.limitRequests));
  headers.set("X-RateLimit-Remaining", String(Math.max(0, result.remainingRequests)));
  headers.set("X-RateLimit-Reset", String(resetEpochSeconds));

  headers.set("X-RateLimit-Limit-Requests", String(result.limitRequests));
  headers.set("X-RateLimit-Remaining-Requests", String(Math.max(0, result.remainingRequests)));
  headers.set("X-RateLimit-Reset-Requests", `${resetRequestsSeconds}s`);

  headers.set("X-RateLimit-Limit-Tokens", String(result.limitTokens));
  headers.set("X-RateLimit-Remaining-Tokens", String(Math.max(0, result.remainingTokens)));
  headers.set("X-RateLimit-Reset-Tokens", `${resetTokensSeconds}s`);

  if (!result.allowed) {
    headers.set("Retry-After", String(result.retryAfterSeconds));
  }
}

export async function checkTenantRateLimit(
  request: Request,
  env: WorkerEnv,
  payload: ChatCompletionRequest,
  options?: {
    tenantId?: string;
    rpmLimit?: number;
    tpmLimit?: number;
  },
): Promise<RateLimitResult | null> {
  if (!env.RATE_LIMITER) {
    return null;
  }

  const tenantId = options?.tenantId ?? (await resolveTenantId(request));
  const defaultLimits = resolveRateLimits(env);
  const rpmLimit =
    options?.rpmLimit && options.rpmLimit > 0 ? options.rpmLimit : defaultLimits.rpmLimit;
  const tpmLimit =
    options?.tpmLimit && options.tpmLimit > 0 ? options.tpmLimit : defaultLimits.tpmLimit;
  const estimatedTokens = estimateRequestTokens(payload);

  const stub = env.RATE_LIMITER.getByName(tenantId);
  return await stub.consume({
    rpmLimit,
    tpmLimit,
    estimatedTokens,
  });
}
