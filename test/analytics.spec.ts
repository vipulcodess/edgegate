import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  aggregateAnalytics,
  computePercentile,
  type AnalyticsOverviewResponse,
} from "../src/analytics/service";
import worker, { type WorkerEnv } from "../src/index";
import { insertRequestLog } from "../src/logging/d1-logger";

function uniqueTenant(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("Analytics overview & percentiles", () => {
  it("computes p50 and p95 percentiles accurately", () => {
    expect(computePercentile([], 0.5)).toBe(0);
    expect(computePercentile([42], 0.95)).toBe(42);

    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(computePercentile(sorted, 0.5)).toBe(50);
    expect(computePercentile(sorted, 0.95)).toBe(100);

    const twenty = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
    expect(computePercentile(twenty, 0.5)).toBe(100);
    expect(computePercentile(twenty, 0.95)).toBe(190);
  });

  it("aggregates cache hit rate, USD saved, latency percentiles, and model breakdown", () => {
    const summary = aggregateAnalytics(
      [
        {
          model: "openai/gpt-4o-mini",
          cache_status: "MISS",
          status: 200,
          latency_ms: 420,
          total_tokens: 1000,
          cost_usd: 0.0012,
          cost_saved_usd: 0,
          fallback_used: 0,
        },
        {
          model: "openai/gpt-4o-mini",
          cache_status: "HIT",
          status: 200,
          latency_ms: 12,
          total_tokens: 1000,
          cost_usd: 0,
          cost_saved_usd: 0.0012,
          fallback_used: 0,
        },
        {
          model: "anthropic/claude-3.5-haiku",
          cache_status: "HIT",
          status: 200,
          latency_ms: 18,
          total_tokens: 500,
          cost_usd: 0,
          cost_saved_usd: 0.0024,
          fallback_used: 1,
        },
        {
          model: "openai/gpt-4o-mini",
          cache_status: "BYPASS",
          status: 502,
          latency_ms: 950,
          total_tokens: 0,
          cost_usd: 0,
          cost_saved_usd: 0,
          fallback_used: 0,
        },
      ],
      "24h",
    );

    expect(summary.totalRequests).toBe(4);
    expect(summary.cacheHits).toBe(2);
    expect(summary.cacheMisses).toBe(1);
    expect(summary.cacheBypasses).toBe(1);
    expect(summary.cacheHitRate).toBeCloseTo(0.5, 5);
    expect(summary.totalCostUsd).toBeCloseTo(0.0012, 6);
    expect(summary.totalCostSavedUsd).toBeCloseTo(0.0036, 6);
    expect(summary.p50LatencyMs).toBe(18);
    expect(summary.p95LatencyMs).toBe(950);
    expect(summary.errorCount).toBe(1);
    expect(summary.fallbackCount).toBe(1);
    expect(summary.modelBreakdown).toHaveLength(2);
    expect(summary.modelBreakdown[0].model).toBe("openai/gpt-4o-mini");
    expect(summary.modelBreakdown[0].requests).toBe(3);
  });

  it("serves GET /v1/analytics/overview with tenant filtering and query filters", async () => {
    const workerEnv = env as WorkerEnv;
    const db = workerEnv.DB!;
    const tenantA = uniqueTenant("analytics-a");
    const tenantB = uniqueTenant("analytics-b");
    const now = Date.now();

    await insertRequestLog(db, {
      id: `req-${crypto.randomUUID()}`,
      createdAt: now - 10_000,
      tenantId: tenantA,
      primaryModel: "openai/gpt-4o-mini",
      model: "openai/gpt-4o-mini",
      cacheStatus: "MISS",
      status: 200,
      latencyMs: 310,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      costUsd: 0.0005,
      costSavedUsd: 0,
      fallbackUsed: false,
      totalAttempts: 1,
      isStreaming: false,
    });

    await insertRequestLog(db, {
      id: `req-${crypto.randomUUID()}`,
      createdAt: now - 5_000,
      tenantId: tenantA,
      primaryModel: "openai/gpt-4o-mini",
      model: "openai/gpt-4o-mini",
      cacheStatus: "HIT",
      status: 200,
      latencyMs: 14,
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      costUsd: 0,
      costSavedUsd: 0.0005,
      fallbackUsed: false,
      totalAttempts: 1,
      isStreaming: false,
    });

    await insertRequestLog(db, {
      id: `req-${crypto.randomUUID()}`,
      createdAt: now - 2_000,
      tenantId: tenantB,
      primaryModel: "anthropic/claude-3.5-haiku",
      model: "anthropic/claude-3.5-haiku",
      cacheStatus: "HIT",
      status: 200,
      latencyMs: 20,
      promptTokens: 200,
      completionTokens: 100,
      totalTokens: 300,
      costUsd: 0,
      costSavedUsd: 0.002,
      fallbackUsed: false,
      totalAttempts: 1,
      isStreaming: false,
    });

    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(
        `https://edgegate.test/v1/analytics/overview?window=24h&tenantId=${encodeURIComponent(tenantA)}`,
      ),
      workerEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const body = (await res.json()) as AnalyticsOverviewResponse;
    expect(body.tenantId).toBe(tenantA);
    expect(body.summary.totalRequests).toBe(2);
    expect(body.summary.cacheHits).toBe(1);
    expect(body.summary.cacheHitRate).toBeCloseTo(0.5, 5);
    expect(body.summary.totalCostSavedUsd).toBeCloseTo(0.0005, 6);
    expect(body.summary.p50LatencyMs).toBe(14);
    expect(body.summary.p95LatencyMs).toBe(310);
    expect(body.logs).toHaveLength(2);
    expect(body.logs[0].cache_status).toBe("HIT");
  });

  it("returns 401 on /v1/analytics/overview when EDGEGATE_REQUIRE_AUTH=true without token", async () => {
    const workerEnv: WorkerEnv = {
      ...(env as WorkerEnv),
      EDGEGATE_REQUIRE_AUTH: "true",
    };
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://edgegate.test/v1/analytics/overview"),
      workerEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
  });
});
