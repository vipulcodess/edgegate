import type {
  AnalyticsOverviewResponse,
  AnalyticsWindow,
  CacheStatus,
  RequestLogRow,
} from "./types";

export interface FetchAnalyticsParams {
  window?: AnalyticsWindow;
  limit?: number;
  cacheStatus?: CacheStatus | null;
  model?: string | null;
}

const DEFAULT_WORKER_URL = "http://127.0.0.1:8787";

export function buildDemoAnalytics(window: AnalyticsWindow = "24h"): AnalyticsOverviewResponse {
  const now = Date.now();
  const logs: RequestLogRow[] = [
    {
      id: "req_demo_01",
      created_at: now - 18_000,
      tenant_id: "org_acme_prod",
      primary_model: "openai/gpt-4o-mini",
      model: "openai/gpt-4o-mini",
      cache_status: "HIT",
      status: 200,
      latency_ms: 11,
      prompt_tokens: 420,
      completion_tokens: 185,
      total_tokens: 605,
      cost_usd: 0,
      cost_saved_usd: 0.000174,
      fallback_used: 0,
      total_attempts: 1,
      is_streaming: 0,
      error_code: null,
    },
    {
      id: "req_demo_02",
      created_at: now - 64_000,
      tenant_id: "org_acme_prod",
      primary_model: "openai/gpt-4o-mini",
      model: "anthropic/claude-3.5-haiku",
      cache_status: "MISS",
      status: 200,
      latency_ms: 540,
      prompt_tokens: 890,
      completion_tokens: 310,
      total_tokens: 1200,
      cost_usd: 0.001952,
      cost_saved_usd: 0,
      fallback_used: 1,
      total_attempts: 2,
      is_streaming: 1,
      error_code: null,
    },
    {
      id: "req_demo_03",
      created_at: now - 140_000,
      tenant_id: "org_acme_prod",
      primary_model: "openai/gpt-4o",
      model: "openai/gpt-4o",
      cache_status: "HIT",
      status: 200,
      latency_ms: 15,
      prompt_tokens: 1400,
      completion_tokens: 520,
      total_tokens: 1920,
      cost_usd: 0,
      cost_saved_usd: 0.0087,
      fallback_used: 0,
      total_attempts: 1,
      is_streaming: 0,
      error_code: null,
    },
    {
      id: "req_demo_04",
      created_at: now - 230_000,
      tenant_id: "org_acme_prod",
      primary_model: "google/gemini-2.0-flash-001",
      model: "google/gemini-2.0-flash-001",
      cache_status: "MISS",
      status: 200,
      latency_ms: 285,
      prompt_tokens: 650,
      completion_tokens: 240,
      total_tokens: 890,
      cost_usd: 0.000161,
      cost_saved_usd: 0,
      fallback_used: 0,
      total_attempts: 1,
      is_streaming: 0,
      error_code: null,
    },
    {
      id: "req_demo_05",
      created_at: now - 390_000,
      tenant_id: "org_acme_prod",
      primary_model: "openai/gpt-4o-mini",
      model: "openai/gpt-4o-mini",
      cache_status: "BYPASS",
      status: 403,
      latency_ms: 8,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cost_usd: 0,
      cost_saved_usd: 0,
      fallback_used: 0,
      total_attempts: 0,
      is_streaming: 0,
      error_code: "prompt_injection_blocked",
    },
  ];

  return {
    tenantId: "org_acme_prod",
    generatedAt: new Date(now).toISOString(),
    source: "demo",
    summary: {
      window,
      totalRequests: 5,
      cacheHits: 2,
      cacheMisses: 2,
      cacheBypasses: 1,
      cacheHitRate: 0.4,
      totalCostUsd: 0.002113,
      totalCostSavedUsd: 0.008874,
      totalTokens: 4615,
      avgLatencyMs: 172,
      p50LatencyMs: 15,
      p95LatencyMs: 540,
      errorCount: 1,
      errorRate: 0.2,
      fallbackCount: 1,
      fallbackRate: 0.2,
      modelBreakdown: [
        {
          model: "openai/gpt-4o-mini",
          requests: 2,
          cacheHits: 1,
          cacheHitRate: 0.5,
          costUsd: 0,
          costSavedUsd: 0.000174,
          avgLatencyMs: 10,
        },
        {
          model: "openai/gpt-4o",
          requests: 1,
          cacheHits: 1,
          cacheHitRate: 1,
          costUsd: 0,
          costSavedUsd: 0.0087,
          avgLatencyMs: 15,
        },
        {
          model: "anthropic/claude-3.5-haiku",
          requests: 1,
          cacheHits: 0,
          cacheHitRate: 0,
          costUsd: 0.001952,
          costSavedUsd: 0,
          avgLatencyMs: 540,
        },
        {
          model: "google/gemini-2.0-flash-001",
          requests: 1,
          cacheHits: 0,
          cacheHitRate: 0,
          costUsd: 0.000161,
          costSavedUsd: 0,
          avgLatencyMs: 285,
        },
      ],
    },
    logs,
  };
}

export async function fetchAnalyticsFromWorker(
  params: FetchAnalyticsParams = {},
): Promise<AnalyticsOverviewResponse> {
  const baseUrl = (process.env.EDGEGATE_API_URL || DEFAULT_WORKER_URL).replace(/\/+$/, "");
  const query = new URLSearchParams();
  query.set("window", params.window ?? "24h");
  query.set("limit", String(params.limit ?? 50));
  if (params.cacheStatus) {
    query.set("cacheStatus", params.cacheStatus);
  }
  if (params.model) {
    query.set("model", params.model);
  }

  const headers: HeadersInit = {};
  const apiKey = process.env.EDGEGATE_API_KEY?.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const res = await fetch(`${baseUrl}/v1/analytics/overview?${query.toString()}`, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Worker returned ${res.status}`);
    }
    const data = (await res.json()) as AnalyticsOverviewResponse;
    return { ...data, source: "worker" };
  } catch {
    return buildDemoAnalytics(params.window ?? "24h");
  }
}
