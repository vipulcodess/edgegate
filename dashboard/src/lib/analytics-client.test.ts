import { afterEach, describe, expect, it, vi } from "vitest";
import { buildDemoAnalytics, fetchAnalyticsFromWorker } from "./analytics-client";

describe("analytics client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("builds a consistent demo analytics snapshot", () => {
    const demo = buildDemoAnalytics("7d");
    expect(demo.source).toBe("demo");
    expect(demo.summary.window).toBe("7d");
    expect(demo.summary.totalRequests).toBe(demo.logs.length);
    expect(demo.summary.cacheHitRate).toBeGreaterThan(0);
    expect(demo.summary.totalCostSavedUsd).toBeGreaterThan(0);
    expect(demo.summary.p50LatencyMs).toBeGreaterThan(0);
    expect(demo.summary.p95LatencyMs).toBeGreaterThanOrEqual(demo.summary.p50LatencyMs);
  });

  it("returns worker data when fetch succeeds and falls back to demo on error", async () => {
    const mockPayload = {
      tenantId: "org_test",
      generatedAt: "2026-12-15T00:00:00.000Z",
      summary: buildDemoAnalytics("24h").summary,
      logs: [],
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(mockPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const live = await fetchAnalyticsFromWorker({ window: "24h", limit: 25 });
    expect(live.source).toBe("worker");
    expect(live.tenantId).toBe("org_test");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const fallback = await fetchAnalyticsFromWorker({ window: "30d" });
    expect(fallback.source).toBe("demo");
    expect(fallback.summary.window).toBe("30d");
  });
});
