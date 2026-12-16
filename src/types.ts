export interface WorkerEnv
  extends Omit<
    Env,
    "RATE_LIMIT_RPM" | "RATE_LIMIT_TPM" | "CACHE_TTL_SECONDS" | "CACHE_KV" | "DB"
  > {
  OPENROUTER_API_KEY?: string;
  FALLBACK_MODELS?: string;
  RATE_LIMIT_RPM?: string;
  RATE_LIMIT_TPM?: string;
  CACHE_TTL_SECONDS?: string;
  PII_REDACTION_ENABLED?: string;
  PROMPT_INJECTION_MODE?: string;
  PROMPT_INJECTION_THRESHOLD?: string;
  PROMPT_INJECTION_CLASSIFIER_MODEL?: string;
  CLERK_JWT_KEY?: string;
  CLERK_JWKS_URL?: string;
  CLERK_ISSUER?: string;
  CLERK_AUTHORIZED_PARTIES?: string;
  CLERK_SECRET_KEY?: string;
  EDGEGATE_REQUIRE_AUTH?: string;
  DEFAULT_PLAN_TIER?: string;
  CACHE_KV?: KVNamespace;
  DB?: D1Database;
}

export type PlanTier = "free" | "pro" | "enterprise";

export interface PlanQuotas {
  tier: PlanTier;
  rpmLimit: number;
  tpmLimit: number;
  monthlyRequestQuota: number;
  monthlyTokenQuota: number;
  maxApiKeys: number;
}

export interface ClerkAuthContext {
  userId: string;
  orgId: string | null;
  orgRole: string | null;
  orgSlug: string | null;
  planTier: PlanTier | null;
  sessionId: string | null;
}

export interface TenantRecord {
  id: string;
  clerkOrgId: string | null;
  clerkUserId: string | null;
  name: string | null;
  planTier: PlanTier;
  rpmLimit: number | null;
  tpmLimit: number | null;
  monthlyRequestQuota: number | null;
  monthlyTokenQuota: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ApiKeySummary {
  id: string;
  tenantId: string;
  clerkOrgId: string | null;
  createdByUserId: string;
  name: string;
  keyPrefix: string;
  planTier: PlanTier | null;
  scopes: string[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
}

export interface QuotaUsageSummary {
  monthStartMs: number;
  requestsUsed: number;
  tokensUsed: number;
  requestsLimit: number;
  tokensLimit: number;
  requestsRemaining: number;
  tokensRemaining: number;
}

export interface ResolvedAuthContext {
  mode: "api_key" | "clerk_jwt" | "legacy";
  tenantId: string;
  planTier: PlanTier;
  quotas: PlanQuotas;
  clerkUserId: string | null;
  clerkOrgId: string | null;
  orgRole: string | null;
  apiKeyId: string | null;
}

export type PromptInjectionMode = "block" | "warn" | "off";

export type PromptInjectionAction = "allowed" | "warned" | "blocked";

export type PromptInjectionCategory =
  | "instruction_override"
  | "system_prompt_leak"
  | "jailbreak_persona"
  | "role_hijack"
  | "obfuscation_evasion";

export interface PromptInjectionMatch {
  category: PromptInjectionCategory;
  rule: string;
  weight: number;
  messageIndex: number;
}

export interface PromptInjectionSummary {
  mode: PromptInjectionMode;
  action: PromptInjectionAction;
  detected: boolean;
  score: number;
  threshold: number;
  heuristicScore: number;
  classifierScore: number;
  classifierSource: "local" | "llm" | "hybrid";
  categories: PromptInjectionCategory[];
  matches: PromptInjectionMatch[];
}

export type PiiType = "email" | "phone" | "api_key" | "ssn";

export interface PiiRedactionSummary {
  redacted: boolean;
  totalRedactions: number;
  counts: Record<PiiType, number>;
  detectedTypes: PiiType[];
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reportedCostUsd?: number;
}

export interface RequestLogEntry {
  id: string;
  createdAt: number;
  tenantId: string;
  primaryModel: string;
  model: string;
  cacheStatus: CacheStatus;
  status: number;
  latencyMs: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  costSavedUsd: number;
  fallbackUsed: boolean;
  totalAttempts: number;
  isStreaming: boolean;
  errorCode?: string | null;
}

export interface RequestLogRow {
  id: string;
  created_at: number;
  tenant_id: string;
  primary_model: string;
  model: string;
  cache_status: CacheStatus;
  status: number;
  latency_ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_usd: number;
  cost_saved_usd: number;
  fallback_used: number;
  total_attempts: number;
  is_streaming: number;
  error_code: string | null;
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

export interface TenantPolicyConfig {
  tenantId: string;
  piiRedactionEnabled: boolean;
  promptInjectionMode: PromptInjectionMode;
  promptInjectionThreshold: number;
  rpmLimit: number;
  tpmLimit: number;
  monthlyRequestQuota: number | null;
  monthlyTokenQuota: number | null;
  updatedAt: number;
  isDefault: boolean;
}

export interface TenantPolicyUpdateInput {
  piiRedactionEnabled?: boolean;
  promptInjectionMode?: PromptInjectionMode;
  promptInjectionThreshold?: number;
  rpmLimit?: number;
  tpmLimit?: number;
  monthlyRequestQuota?: number | null;
  monthlyTokenQuota?: number | null;
}
