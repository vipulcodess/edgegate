export type AnalyticsWindow = "24h" | "7d" | "30d" | "all";
export type CacheStatus = "HIT" | "MISS" | "BYPASS";

export interface ModelAnalytics {
  model: string;
  requests: number;
  cacheHits: number;
  cacheHitRate: number;
  costUsd: number;
  costSavedUsd: number;
  avgLatencyMs: number;
}

export interface AnalyticsSummary {
  window: AnalyticsWindow;
  totalRequests: number;
  cacheHits: number;
  cacheMisses: number;
  cacheBypasses: number;
  cacheHitRate: number;
  totalCostUsd: number;
  totalCostSavedUsd: number;
  totalTokens: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  errorCount: number;
  errorRate: number;
  fallbackCount: number;
  fallbackRate: number;
  modelBreakdown: ModelAnalytics[];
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

export interface AnalyticsOverviewResponse {
  tenantId: string | null;
  generatedAt: string;
  summary: AnalyticsSummary;
  logs: RequestLogRow[];
  source?: "worker" | "demo";
}

export type PromptInjectionMode = "block" | "warn" | "off";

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

export interface PolicyUpdatePayload {
  piiRedactionEnabled: boolean;
  promptInjectionMode: PromptInjectionMode;
  promptInjectionThreshold: number;
  rpmLimit: number;
  tpmLimit: number;
  monthlyRequestQuota: number | null;
  monthlyTokenQuota: number | null;
}

export interface PolicyResponse extends TenantPolicyConfig {
  source: "worker" | "demo";
}
