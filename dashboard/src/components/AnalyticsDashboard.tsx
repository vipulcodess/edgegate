"use client";

import { useCallback, useMemo, useState } from "react";
import {
  Activity,
  Clock,
  Database,
  DollarSign,
  RefreshCw,
  ShieldAlert,
  Zap,
} from "lucide-react";
import {
  formatCompactNumber,
  formatLatency,
  formatPercent,
  formatTimestamp,
  formatUsd,
} from "@/lib/format";
import type {
  AnalyticsOverviewResponse,
  AnalyticsWindow,
  CacheStatus,
  PolicyResponse,
} from "@/lib/types";
import { PolicyEditor } from "./PolicyEditor";

interface AnalyticsDashboardProps {
  initialData: AnalyticsOverviewResponse;
  initialPolicy: PolicyResponse;
}

const WINDOWS: { value: AnalyticsWindow; label: string }[] = [
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "all", label: "All time" },
];

const CACHE_FILTERS: { value: CacheStatus | "ALL"; label: string }[] = [
  { value: "ALL", label: "All" },
  { value: "HIT", label: "Cache HIT" },
  { value: "MISS", label: "Cache MISS" },
  { value: "BYPASS", label: "Bypass" },
];

function CacheBadge({ status }: { status: CacheStatus }) {
  if (status === "HIT") {
    return (
      <span className="inline-flex items-center rounded-md bg-emerald-500/15 px-2 py-0.5 text-xs font-medium text-emerald-400 ring-1 ring-inset ring-emerald-500/30">
        HIT
      </span>
    );
  }
  if (status === "MISS") {
    return (
      <span className="inline-flex items-center rounded-md bg-sky-500/15 px-2 py-0.5 text-xs font-medium text-sky-400 ring-1 ring-inset ring-sky-500/30">
        MISS
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-md bg-zinc-700/40 px-2 py-0.5 text-xs font-medium text-zinc-300 ring-1 ring-inset ring-zinc-600/40">
      BYPASS
    </span>
  );
}

function StatusBadge({ status }: { status: number }) {
  if (status >= 200 && status < 300) {
    return (
      <span className="tabular-nums text-xs font-medium text-emerald-400">{status}</span>
    );
  }
  if (status >= 400 && status < 500) {
    return (
      <span className="tabular-nums text-xs font-medium text-amber-400">{status}</span>
    );
  }
  return <span className="tabular-nums text-xs font-medium text-rose-400">{status}</span>;
}

export function AnalyticsDashboard({
  initialData,
  initialPolicy,
}: AnalyticsDashboardProps) {
  const [activeTab, setActiveTab] = useState<"analytics" | "policies">("analytics");
  const [data, setData] = useState<AnalyticsOverviewResponse>(initialData);
  const [window, setWindow] = useState<AnalyticsWindow>(initialData.summary.window);
  const [cacheFilter, setCacheFilter] = useState<CacheStatus | "ALL">("ALL");
  const [modelQuery, setModelQuery] = useState("");
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(
    async (nextWindow: AnalyticsWindow) => {
      setLoading(true);
      try {
        const res = await fetch(`/api/analytics?window=${nextWindow}&limit=100`, {
          cache: "no-store",
        });
        if (res.ok) {
          const nextData = (await res.json()) as AnalyticsOverviewResponse;
          setData(nextData);
        }
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  const handleWindowChange = async (nextWindow: AnalyticsWindow) => {
    setWindow(nextWindow);
    await refresh(nextWindow);
  };

  const filteredLogs = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    return data.logs.filter((row) => {
      if (cacheFilter !== "ALL" && row.cache_status !== cacheFilter) {
        return false;
      }
      if (q && !row.model.toLowerCase().includes(q) && !row.tenant_id.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [data.logs, cacheFilter, modelQuery]);

  const { summary } = data;
  const isDemo = data.source === "demo";

  return (
    <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
      {/* Header */}
      <header className="mb-8 flex flex-col gap-4 border-b border-zinc-800/80 pb-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <Zap className="h-5 w-5" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
              EdgeGate Analytics
            </h1>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${
                isDemo
                  ? "bg-amber-500/10 text-amber-300 ring-amber-500/30"
                  : "bg-emerald-500/10 text-emerald-300 ring-emerald-500/30"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isDemo ? "bg-amber-400" : "bg-emerald-400"
                }`}
              />
              {isDemo ? "Demo Snapshot (Worker offline)" : "Live Worker D1"}
            </span>
          </div>
          <p className="mt-1.5 text-sm text-zinc-400">
            Edge proxy telemetry: KV cache hit-rate, USD saved, p50/p95 latency, and request logs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-1">
            <button
              type="button"
              onClick={() => setActiveTab("analytics")}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === "analytics"
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Analytics
            </button>
            <button
              type="button"
              onClick={() => setActiveTab("policies")}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                activeTab === "policies"
                  ? "bg-emerald-500/15 text-emerald-300"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Guardrails & Rate Limits
            </button>
          </div>

          {activeTab === "analytics" && (
            <>
              <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-1">
                {WINDOWS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    onClick={() => handleWindowChange(item.value)}
                    className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                      window === item.value
                        ? "bg-zinc-800 text-zinc-100"
                        : "text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => refresh(window)}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition-colors hover:bg-zinc-800 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
                Refresh
              </button>
            </>
          )}
        </div>
      </header>

      {activeTab === "policies" ? (
        <PolicyEditor initialPolicy={initialPolicy} />
      ) : (
        <>

      {/* KPI Grid */}
      <section className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
            <span>Cache Hit-Rate</span>
            <Database className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
            {formatPercent(summary.cacheHitRate)}
          </div>
          <p className="mt-1.5 text-xs text-zinc-400 tabular-nums">
            {summary.cacheHits} hits · {summary.cacheMisses} misses · {summary.cacheBypasses} bypass
          </p>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
            <span>USD Saved (Cache)</span>
            <DollarSign className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold tracking-tight text-emerald-400 tabular-nums">
            {formatUsd(summary.totalCostSavedUsd)}
          </div>
          <p className="mt-1.5 text-xs text-zinc-400 tabular-nums">
            Upstream spend: {formatUsd(summary.totalCostUsd)}
          </p>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
            <span>p50 / p95 Latency</span>
            <Clock className="h-4 w-4 text-sky-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2 text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
            <span>{formatLatency(summary.p50LatencyMs)}</span>
            <span className="text-sm font-normal text-zinc-500">/</span>
            <span className="text-lg text-zinc-300">{formatLatency(summary.p95LatencyMs)}</span>
          </div>
          <p className="mt-1.5 text-xs text-zinc-400 tabular-nums">
            Avg latency: {formatLatency(summary.avgLatencyMs)}
          </p>
        </div>

        <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
          <div className="flex items-center justify-between text-xs font-medium text-zinc-400">
            <span>Total Requests</span>
            <Activity className="h-4 w-4 text-zinc-400" />
          </div>
          <div className="mt-2 text-2xl font-semibold tracking-tight text-zinc-100 tabular-nums">
            {formatCompactNumber(summary.totalRequests)}
          </div>
          <p className="mt-1.5 text-xs text-zinc-400 tabular-nums">
            {formatCompactNumber(summary.totalTokens)} tokens · {summary.fallbackCount} fallbacks ·{" "}
            {summary.errorCount} errors
          </p>
        </div>
      </section>

      {/* Model Breakdown */}
      <section className="mb-8 rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-semibold text-zinc-100">Model Breakdown</h2>
          <span className="text-xs text-zinc-400">
            {summary.modelBreakdown.length} active model
            {summary.modelBreakdown.length === 1 ? "" : "s"}
          </span>
        </div>

        {summary.modelBreakdown.length === 0 ? (
          <p className="py-4 text-sm text-zinc-500">No model traffic recorded in this window.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-800 text-xs font-medium text-zinc-400">
                  <th className="pb-2.5 pr-4">Model</th>
                  <th className="pb-2.5 pr-4 text-right">Requests</th>
                  <th className="pb-2.5 pr-4 text-right">Cache Hit-Rate</th>
                  <th className="pb-2.5 pr-4 text-right">Avg Latency</th>
                  <th className="pb-2.5 pr-4 text-right">Spend</th>
                  <th className="pb-2.5 text-right">USD Saved</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/60">
                {summary.modelBreakdown.map((item) => (
                  <tr key={item.model} className="text-xs">
                    <td className="py-2.5 pr-4 font-mono text-zinc-200">{item.model}</td>
                    <td className="py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {item.requests}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums text-emerald-400">
                      {formatPercent(item.cacheHitRate)}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {formatLatency(item.avgLatencyMs)}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {formatUsd(item.costUsd)}
                    </td>
                    <td className="py-2.5 text-right tabular-nums font-medium text-emerald-400">
                      {formatUsd(item.costSavedUsd)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Request Logs */}
      <section className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-5">
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Recent Request Logs</h2>
            <p className="text-xs text-zinc-400">
              Showing {filteredLogs.length} of {data.logs.length} logged requests
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              value={modelQuery}
              onChange={(e) => setModelQuery(e.target.value)}
              placeholder="Filter by model or tenant..."
              className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-200 placeholder:text-zinc-500 focus:border-zinc-600 focus:outline-none"
            />
            <div className="inline-flex rounded-lg border border-zinc-800 bg-zinc-950 p-0.5">
              {CACHE_FILTERS.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  onClick={() => setCacheFilter(item.value)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                    cacheFilter === item.value
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-zinc-800 font-medium text-zinc-400">
                <th className="pb-2.5 pr-4">Time</th>
                <th className="pb-2.5 pr-4">Status</th>
                <th className="pb-2.5 pr-4">Cache</th>
                <th className="pb-2.5 pr-4">Model</th>
                <th className="pb-2.5 pr-4 text-right">Latency</th>
                <th className="pb-2.5 pr-4 text-right">Tokens</th>
                <th className="pb-2.5 pr-4 text-right">Cost</th>
                <th className="pb-2.5 pr-4 text-right">Saved</th>
                <th className="pb-2.5">Tenant</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/60">
              {filteredLogs.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-sm text-zinc-500">
                    No request logs match the current filter.
                  </td>
                </tr>
              ) : (
                filteredLogs.map((row) => (
                  <tr key={row.id} className="hover:bg-zinc-800/30">
                    <td className="whitespace-nowrap py-2.5 pr-4 tabular-nums text-zinc-400">
                      {formatTimestamp(row.created_at)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4">
                      <StatusBadge status={row.status} />
                      {row.error_code ? (
                        <span
                          title={row.error_code}
                          className="ml-1.5 inline-flex items-center text-amber-400"
                        >
                          <ShieldAlert className="h-3.5 w-3.5" />
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4">
                      <CacheBadge status={row.cache_status} />
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-zinc-200">
                      <span>{row.model}</span>
                      {row.fallback_used === 1 ? (
                        <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 font-sans text-[10px] font-medium text-amber-300">
                          fallback
                        </span>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {formatLatency(row.latency_ms)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {formatCompactNumber(row.total_tokens)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums text-zinc-300">
                      {formatUsd(row.cost_usd)}
                    </td>
                    <td className="whitespace-nowrap py-2.5 pr-4 text-right tabular-nums font-medium text-emerald-400">
                      {row.cost_saved_usd > 0 ? formatUsd(row.cost_saved_usd) : "—"}
                    </td>
                    <td className="max-w-[140px] truncate py-2.5 font-mono text-zinc-400">
                      {row.tenant_id}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>
        </>
      )}
    </div>
  );
}
