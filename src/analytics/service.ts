import { ensureRequestLogsSchema } from "../logging/d1-logger";
import type { CacheStatus, RequestLogRow } from "../types";

export type AnalyticsWindow = "24h" | "7d" | "30d" | "all";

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

export interface AnalyticsOverviewResponse {
  tenantId: string | null;
  generatedAt: string;
  summary: AnalyticsSummary;
  logs: RequestLogRow[];
}

const WINDOW_MS: Record<Exclude<AnalyticsWindow, "all">, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
};

export function parseAnalyticsWindow(raw: string | null): AnalyticsWindow {
  if (raw === "24h" || raw === "7d" || raw === "30d" || raw === "all") {
    return raw;
  }
  return "24h";
}

export function roundUsd(amount: number): number {
  return Math.round(amount * 1e8) / 1e8;
}

/**
 * Computes the nearest-rank percentile (0..1) from an already-sorted ascending numeric array.
 */
export function computePercentile(sortedAsc: number[], percentile: number): number {
  if (sortedAsc.length === 0) {
    return 0;
  }
  const clamped = Math.min(Math.max(percentile, 0), 1);
  const index = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil(clamped * sortedAsc.length) - 1),
  );
  return Math.round(sortedAsc[index]);
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*request_logs/i.test(message);
}

interface RawMetricRow {
  model: string;
  cache_status: CacheStatus;
  status: number;
  latency_ms: number;
  total_tokens: number;
  cost_usd: number;
  cost_saved_usd: number;
  fallback_used: number;
}

export function aggregateAnalytics(
  rows: RawMetricRow[],
  window: AnalyticsWindow,
): AnalyticsSummary {
  const totalRequests = rows.length;
  if (totalRequests === 0) {
    return {
      window,
      totalRequests: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheBypasses: 0,
      cacheHitRate: 0,
      totalCostUsd: 0,
      totalCostSavedUsd: 0,
      totalTokens: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      errorCount: 0,
      errorRate: 0,
      fallbackCount: 0,
      fallbackRate: 0,
      modelBreakdown: [],
    };
  }

  let cacheHits = 0;
  let cacheMisses = 0;
  let cacheBypasses = 0;
  let totalCostUsd = 0;
  let totalCostSavedUsd = 0;
  let totalTokens = 0;
  let totalLatencyMs = 0;
  let errorCount = 0;
  let fallbackCount = 0;
  const latencies: number[] = [];

  const modelMap = new Map<
    string,
    {
      requests: number;
      cacheHits: number;
      costUsd: number;
      costSavedUsd: number;
      latencySum: number;
    }
  >();

  for (const row of rows) {
    if (row.cache_status === "HIT") cacheHits += 1;
    else if (row.cache_status === "MISS") cacheMisses += 1;
    else cacheBypasses += 1;

    totalCostUsd += row.cost_usd || 0;
    totalCostSavedUsd += row.cost_saved_usd || 0;
    totalTokens += row.total_tokens || 0;

    const latency = Math.max(0, row.latency_ms || 0);
    totalLatencyMs += latency;
    latencies.push(latency);

    if (row.status >= 400) errorCount += 1;
    if (row.fallback_used === 1) fallbackCount += 1;

    const existing = modelMap.get(row.model) ?? {
      requests: 0,
      cacheHits: 0,
      costUsd: 0,
      costSavedUsd: 0,
      latencySum: 0,
    };
    existing.requests += 1;
    if (row.cache_status === "HIT") existing.cacheHits += 1;
    existing.costUsd += row.cost_usd || 0;
    existing.costSavedUsd += row.cost_saved_usd || 0;
    existing.latencySum += latency;
    modelMap.set(row.model, existing);
  }

  latencies.sort((a, b) => a - b);

  const modelBreakdown: ModelAnalytics[] = Array.from(modelMap.entries())
    .map(([model, stats]) => ({
      model,
      requests: stats.requests,
      cacheHits: stats.cacheHits,
      cacheHitRate: stats.requests > 0 ? stats.cacheHits / stats.requests : 0,
      costUsd: roundUsd(stats.costUsd),
      costSavedUsd: roundUsd(stats.costSavedUsd),
      avgLatencyMs: Math.round(stats.latencySum / stats.requests),
    }))
    .sort((a, b) => b.requests - a.requests);

  return {
    window,
    totalRequests,
    cacheHits,
    cacheMisses,
    cacheBypasses,
    cacheHitRate: cacheHits / totalRequests,
    totalCostUsd: roundUsd(totalCostUsd),
    totalCostSavedUsd: roundUsd(totalCostSavedUsd),
    totalTokens,
    avgLatencyMs: Math.round(totalLatencyMs / totalRequests),
    p50LatencyMs: computePercentile(latencies, 0.5),
    p95LatencyMs: computePercentile(latencies, 0.95),
    errorCount,
    errorRate: errorCount / totalRequests,
    fallbackCount,
    fallbackRate: fallbackCount / totalRequests,
    modelBreakdown,
  };
}

export async function queryAnalyticsOverview(
  db: D1Database,
  options: {
    tenantId?: string | null;
    window?: AnalyticsWindow;
    limit?: number;
    cacheStatus?: CacheStatus | null;
    model?: string | null;
    nowMs?: number;
  } = {},
): Promise<AnalyticsOverviewResponse> {
  const window = options.window ?? "24h";
  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 200);
  const nowMs = options.nowMs ?? Date.now();
  const minCreatedAt = window === "all" ? 0 : nowMs - WINDOW_MS[window];

  const whereClauses: string[] = ["created_at >= ?"];
  const params: (string | number)[] = [minCreatedAt];

  if (options.tenantId) {
    whereClauses.push("tenant_id = ?");
    params.push(options.tenantId);
  }
  if (options.cacheStatus) {
    whereClauses.push("cache_status = ?");
    params.push(options.cacheStatus);
  }
  if (options.model) {
    whereClauses.push("model = ?");
    params.push(options.model);
  }

  const whereSql = whereClauses.join(" AND ");

  const runQueries = async (): Promise<{ metrics: RawMetricRow[]; logs: RequestLogRow[] }> => {
    const metricsStmt = db
      .prepare(
        `SELECT model, cache_status, status, latency_ms, total_tokens, cost_usd, cost_saved_usd, fallback_used
         FROM request_logs
         WHERE ${whereSql}
         ORDER BY created_at DESC`,
      )
      .bind(...params);

    const logsStmt = db
      .prepare(
        `SELECT *
         FROM request_logs
         WHERE ${whereSql}
         ORDER BY created_at DESC
         LIMIT ?`,
      )
      .bind(...params, limit);

    const [metricsRes, logsRes] = await Promise.all([
      metricsStmt.all<RawMetricRow>(),
      logsStmt.all<RequestLogRow>(),
    ]);

    return {
      metrics: metricsRes.results ?? [],
      logs: logsRes.results ?? [],
    };
  };

  let data: { metrics: RawMetricRow[]; logs: RequestLogRow[] };
  try {
    data = await runQueries();
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
    await ensureRequestLogsSchema(db);
    data = { metrics: [], logs: [] };
  }

  return {
    tenantId: options.tenantId ?? null,
    generatedAt: new Date(nowMs).toISOString(),
    summary: aggregateAnalytics(data.metrics, window),
    logs: data.logs,
  };
}
