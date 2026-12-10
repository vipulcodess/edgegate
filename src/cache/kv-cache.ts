import type {
  CacheStatus,
  CachedChatResponse,
  ChatCompletionRequest,
  ChatMessage,
  WorkerEnv,
} from "../types";

const DEFAULT_CACHE_TTL_SECONDS = 3600;
const MIN_KV_EXPIRATION_TTL_SECONDS = 60;
const CACHE_KEY_PREFIX = "edgegate:cache:v1";

const CACHE_PARAM_KEYS = [
  "temperature",
  "top_p",
  "max_tokens",
  "stop",
  "seed",
  "response_format",
  "tools",
  "tool_choice",
  "frequency_penalty",
  "presence_penalty",
  "n",
  "logit_bias",
  "logprobs",
  "top_logprobs",
] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeInt(raw: string | null | undefined): number | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Normalizes prompt text by trimming outer whitespace and collapsing internal whitespace runs.
 */
export function normalizePromptText(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Recursively sorts object keys and omits undefined values for deterministic JSON serialization.
 */
export function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }

  if (isPlainObject(value)) {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value).sort();
    for (const key of keys) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeValue(entry);
      }
    }
    return sorted;
  }

  return value;
}

function normalizeMessageContent(content: unknown): unknown {
  if (typeof content === "string") {
    return normalizePromptText(content);
  }

  if (Array.isArray(content)) {
    return content.map((part) => {
      if (isPlainObject(part) && part.type === "text" && typeof part.text === "string") {
        return canonicalizeValue({
          ...part,
          text: normalizePromptText(part.text),
        });
      }
      return canonicalizeValue(part);
    });
  }

  return canonicalizeValue(content);
}

function normalizeMessage(message: ChatMessage): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    role: message.role.trim().toLowerCase(),
    content: normalizeMessageContent(message.content),
  };

  for (const key of Object.keys(message).sort()) {
    if (key === "role" || key === "content") {
      continue;
    }
    const value = message[key];
    if (value !== undefined) {
      normalized[key] = canonicalizeValue(value);
    }
  }

  return normalized;
}

/**
 * Builds a canonicalized, prompt-normalized payload for deterministic cache key hashing.
 * Excludes routing-only and stream fields such as `fallback_models`, `stream`, and `user`.
 */
export function buildNormalizedCachePayload(payload: ChatCompletionRequest): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    model: payload.model.trim(),
    messages: payload.messages.map((message) => normalizeMessage(message)),
  };

  for (const key of CACHE_PARAM_KEYS) {
    const value = payload[key];
    if (value !== undefined) {
      normalized[key] = canonicalizeValue(value);
    }
  }

  return canonicalizeValue(normalized) as Record<string, unknown>;
}

/**
 * Computes a deterministic SHA-256 cache key for a normalized chat completion request.
 */
export async function computePromptCacheKey(
  payload: ChatCompletionRequest,
  tenantId?: string,
): Promise<{ key: string; hash: string }> {
  const canonicalPayload = buildNormalizedCachePayload(payload);
  const serialized = JSON.stringify(canonicalPayload);
  const bytes = new TextEncoder().encode(serialized);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

  const key = tenantId ? `${CACHE_KEY_PREFIX}:${tenantId}:${hash}` : `${CACHE_KEY_PREFIX}:${hash}`;
  return { key, hash };
}

/**
 * Resolves cache TTL in seconds.
 * Precedence: `X-EdgeGate-Cache-TTL` header -> `env.CACHE_TTL_SECONDS` -> 3600s default.
 */
export function resolveCacheTtlSeconds(request: Request, env: WorkerEnv): number {
  const headerTtl = parseNonNegativeInt(request.headers.get("X-EdgeGate-Cache-TTL"));
  if (headerTtl !== null) {
    return headerTtl;
  }

  const envTtl = parseNonNegativeInt(env.CACHE_TTL_SECONDS);
  if (envTtl !== null) {
    return envTtl;
  }

  return DEFAULT_CACHE_TTL_SECONDS;
}

function hasNoCacheDirective(headerValue: string | null): boolean {
  if (!headerValue) {
    return false;
  }
  const lower = headerValue.toLowerCase();
  return lower.includes("no-cache") || lower.includes("no-store");
}

/**
 * Determines whether a request should bypass the KV response cache.
 */
export function shouldBypassCache(
  request: Request,
  payload: ChatCompletionRequest,
  env: WorkerEnv,
  ttlSeconds: number,
): boolean {
  if (!env.CACHE_KV || ttlSeconds <= 0 || payload.stream === true) {
    return true;
  }

  if (
    hasNoCacheDirective(request.headers.get("Cache-Control")) ||
    hasNoCacheDirective(request.headers.get("X-EdgeGate-Cache-Control"))
  ) {
    return true;
  }

  return false;
}

/**
 * Reads a cached response from KV and enforces exact logical TTL expiration.
 */
export async function getCachedChatResponse(
  kv: KVNamespace,
  cacheKey: string,
  nowMs = Date.now(),
): Promise<CachedChatResponse | null> {
  try {
    const raw = await kv.get<CachedChatResponse>(cacheKey, "json");
    if (!raw || typeof raw.body !== "string" || typeof raw.cachedAt !== "number") {
      return null;
    }

    const ttlMs = raw.ttlSeconds * 1000;
    if (ttlMs <= 0 || nowMs - raw.cachedAt >= ttlMs) {
      return null;
    }

    return raw;
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        message: "kv_cache_read_failed",
        cacheKey,
        error: error instanceof Error ? error.message : "Unknown KV read error",
      }),
    );
    return null;
  }
}

/**
 * Stores a successful chat completion response in KV with configured TTL.
 * Clamps KV's `expirationTtl` to at least 60s while preserving exact `ttlSeconds` in metadata.
 */
export async function putCachedChatResponse(
  kv: KVNamespace,
  cacheKey: string,
  entry: CachedChatResponse,
): Promise<void> {
  if (entry.ttlSeconds <= 0) {
    return;
  }

  const expirationTtl = Math.max(MIN_KV_EXPIRATION_TTL_SECONDS, entry.ttlSeconds);
  try {
    await kv.put(cacheKey, JSON.stringify(entry), { expirationTtl });
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        message: "kv_cache_write_failed",
        cacheKey,
        error: error instanceof Error ? error.message : "Unknown KV write error",
      }),
    );
  }
}

/**
 * Applies EdgeGate cache status and diagnostic headers to an outgoing response.
 */
export function applyCacheHeaders(
  headers: Headers,
  status: CacheStatus,
  cacheHash?: string,
  ttlSeconds?: number,
): void {
  headers.set("X-EdgeGate-Cache", status);
  if (cacheHash) {
    headers.set("X-EdgeGate-Cache-Key", cacheHash);
  }
  if (ttlSeconds !== undefined && ttlSeconds > 0) {
    headers.set("X-EdgeGate-Cache-TTL", String(ttlSeconds));
  }
}
