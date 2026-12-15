import { NextRequest, NextResponse } from "next/server";
import { fetchAnalyticsFromWorker } from "@/lib/analytics-client";
import type { AnalyticsWindow, CacheStatus } from "@/lib/types";

function parseWindow(raw: string | null): AnalyticsWindow {
  if (raw === "24h" || raw === "7d" || raw === "30d" || raw === "all") {
    return raw;
  }
  return "24h";
}

function parseCacheStatus(raw: string | null): CacheStatus | null {
  if (raw === "HIT" || raw === "MISS" || raw === "BYPASS") {
    return raw;
  }
  return null;
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const window = parseWindow(searchParams.get("window"));
  const cacheStatus = parseCacheStatus(searchParams.get("cacheStatus"));
  const model = searchParams.get("model")?.trim() || null;
  const rawLimit = Number(searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(1, rawLimit), 200) : 50;

  const data = await fetchAnalyticsFromWorker({
    window,
    limit,
    cacheStatus,
    model,
  });

  return NextResponse.json(data);
}
