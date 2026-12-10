export interface WorkerEnv
  extends Omit<Env, "RATE_LIMIT_RPM" | "RATE_LIMIT_TPM" | "CACHE_TTL_SECONDS" | "CACHE_KV"> {
  OPENROUTER_API_KEY?: string;
  FALLBACK_MODELS?: string;
  RATE_LIMIT_RPM?: string;
  RATE_LIMIT_TPM?: string;
  CACHE_TTL_SECONDS?: string;
  CACHE_KV?: KVNamespace;
}

export type CacheStatus = "HIT" | "MISS" | "BYPASS";

export interface CachedChatResponse {
  body: string;
  status: number;
  contentType: string;
  model: string;
  cachedAt: number;
  ttlSeconds: number;
}

export interface RateLimitConsumeInput {
  rpmLimit: number;
  tpmLimit: number;
  estimatedTokens: number;
  nowMs?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limitRequests: number;
  remainingRequests: number;
  resetRequestsMs: number;
  limitTokens: number;
  remainingTokens: number;
  resetTokensMs: number;
  retryAfterSeconds: number;
  nowMs: number;
  reason?: "rpm_exceeded" | "tpm_exceeded";
}

export interface AttemptTelemetry {
  attempt: number;
  model: string;
  status: number | null;
  latencyMs: number;
  outcome: "success" | "retryable_error" | "non_retryable_error" | "network_error";
  error?: string;
}

export interface RoutingTelemetry {
  requestId: string;
  primaryModel: string;
  selectedModel: string;
  fallbackUsed: boolean;
  totalAttempts: number;
  totalLatencyMs: number;
  attempts: AttemptTelemetry[];
}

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

export interface ChatMessage {
  role: string;
  content: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
  [key: string]: unknown;
}

export interface ChatCompletionRequest {
  model: string;
  messages: ChatMessage[];
  fallback_models?: string[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  [key: string]: unknown;
}
