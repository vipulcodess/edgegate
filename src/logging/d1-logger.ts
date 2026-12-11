import type { RequestLogEntry, RequestLogRow, TokenUsage } from "../types";

interface ModelPricing {
  inputUsdPer1M: number;
  outputUsdPer1M: number;
}

const DEFAULT_MODEL_PRICING: ModelPricing = {
  inputUsdPer1M: 0.5,
  outputUsdPer1M: 1.5,
};

const MODEL_PRICING_PER_1M: Record<string, ModelPricing> = {
  "openai/gpt-4o-mini": { inputUsdPer1M: 0.15, outputUsdPer1M: 0.6 },
  "openai/gpt-4o": { inputUsdPer1M: 2.5, outputUsdPer1M: 10.0 },
  "openai/gpt-4.1-mini": { inputUsdPer1M: 0.4, outputUsdPer1M: 1.6 },
  "anthropic/claude-3.5-haiku": { inputUsdPer1M: 0.8, outputUsdPer1M: 4.0 },
  "anthropic/claude-3.5-sonnet": { inputUsdPer1M: 3.0, outputUsdPer1M: 15.0 },
  "google/gemini-2.0-flash-001": { inputUsdPer1M: 0.1, outputUsdPer1M: 0.4 },
  "meta-llama/llama-3.3-70b-instruct": { inputUsdPer1M: 0.12, outputUsdPer1M: 0.3 },
};

const EMPTY_USAGE: TokenUsage = {
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
};

const CREATE_REQUEST_LOGS_SQL = `CREATE TABLE IF NOT EXISTS request_logs (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  tenant_id TEXT NOT NULL,
  primary_model TEXT NOT NULL,
  model TEXT NOT NULL,
  cache_status TEXT NOT NULL,
  status INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  cost_saved_usd REAL NOT NULL DEFAULT 0,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  total_attempts INTEGER NOT NULL DEFAULT 0,
  is_streaming INTEGER NOT NULL DEFAULT 0,
  error_code TEXT
)`;

const CREATE_INDEXES_SQL = [
  "CREATE INDEX IF NOT EXISTS idx_request_logs_created_at ON request_logs (created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_request_logs_tenant_created ON request_logs (tenant_id, created_at DESC)",
  "CREATE INDEX IF NOT EXISTS idx_request_logs_model_created ON request_logs (model, created_at DESC)",
];

function roundUsd(amount: number): number {
  return Math.round(amount * 1e8) / 1e8;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts OpenAI/OpenRouter token usage and optional reported USD cost from a parsed payload.
 */
export function extractUsageFromObject(raw: unknown): TokenUsage | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.usage)) {
    return null;
  }

  const usage = raw.usage;
  const promptTokens = toNonNegativeInt(usage.prompt_tokens);
  const completionTokens = toNonNegativeInt(usage.completion_tokens);
  const rawTotal = toNonNegativeInt(usage.total_tokens);
  const totalTokens = rawTotal > 0 ? rawTotal : promptTokens + completionTokens;
  const reportedCostUsd =
    typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0
      ? usage.cost
      : undefined;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    reportedCostUsd,
  };
}

/**
 * Parses a JSON completion response body and extracts token usage, returning zeros if unavailable.
 */
export function extractUsageFromBody(bodyText: string): TokenUsage {
  if (!bodyText) {
    return { ...EMPTY_USAGE };
  }

  try {
    const parsed: unknown = JSON.parse(bodyText);
    return extractUsageFromObject(parsed) ?? { ...EMPTY_USAGE };
  } catch {
    return { ...EMPTY_USAGE };
  }
}

/**
 * Estimates USD cost for a request from reported upstream cost or per-model token pricing.
 */
export function estimateCostUsd(model: string, usage: TokenUsage): number {
  if (usage.reportedCostUsd !== undefined) {
    return roundUsd(usage.reportedCostUsd);
  }

  const pricing = MODEL_PRICING_PER_1M[model.trim()] ?? DEFAULT_MODEL_PRICING;
  if (usage.promptTokens === 0 && usage.completionTokens === 0 && usage.totalTokens > 0) {
    const blendedRate = (pricing.inputUsdPer1M + pricing.outputUsdPer1M) / 2;
    return roundUsd((usage.totalTokens * blendedRate) / 1_000_000);
  }

  const inputCost = (usage.promptTokens * pricing.inputUsdPer1M) / 1_000_000;
  const outputCost = (usage.completionTokens * pricing.outputUsdPer1M) / 1_000_000;
  return roundUsd(inputCost + outputCost);
}

/**
 * Creates a pass-through TransformStream that taps SSE frames for final token usage
 * without buffering or delaying downstream chunks.
 */
export function createSseUsageTap(
  onComplete: (usage: TokenUsage) => void | Promise<void>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let lineBuffer = "";
  let latestUsage: TokenUsage = { ...EMPTY_USAGE };

  const inspectLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      return;
    }
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(payload);
      const usage = extractUsageFromObject(parsed);
      if (usage) {
        latestUsage = usage;
      }
    } catch {
      // Ignore partial or non-JSON SSE data frames.
    }
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      lineBuffer += decoder.decode(chunk, { stream: true });
      const lines = lineBuffer.split(/\r?\n/);
      lineBuffer = lines.pop() ?? "";
      for (const line of lines) {
        inspectLine(line);
      }
    },
    async flush() {
      lineBuffer += decoder.decode();
      if (lineBuffer.length > 0) {
        inspectLine(lineBuffer);
      }
      await onComplete(latestUsage);
    },
  });
}

function isMissingTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no such table:\s*request_logs/i.test(message);
}

/**
 * Ensures the `request_logs` table and its query indexes exist in D1.
 */
export async function ensureRequestLogsSchema(db: D1Database): Promise<void> {
  await db.batch([
    db.prepare(CREATE_REQUEST_LOGS_SQL),
    ...CREATE_INDEXES_SQL.map((sql) => db.prepare(sql)),
  ]);
}

async function executeInsert(db: D1Database, entry: RequestLogEntry): Promise<void> {
  await db
    .prepare(
      `INSERT OR REPLACE INTO request_logs (
        id, created_at, tenant_id, primary_model, model, cache_status,
        status, latency_ms, prompt_tokens, completion_tokens, total_tokens,
        cost_usd, cost_saved_usd, fallback_used, total_attempts, is_streaming, error_code
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      entry.id,
      entry.createdAt,
      entry.tenantId,
      entry.primaryModel,
      entry.model,
      entry.cacheStatus,
      entry.status,
      Math.max(0, Math.round(entry.latencyMs)),
      entry.promptTokens,
      entry.completionTokens,
      entry.totalTokens,
      entry.costUsd,
      entry.costSavedUsd,
      entry.fallbackUsed ? 1 : 0,
      entry.totalAttempts,
      entry.isStreaming ? 1 : 0,
      entry.errorCode ?? null,
    )
    .run();
}

/**
 * Inserts a single request log row into D1, bootstrapping the schema if needed.
 */
export async function insertRequestLog(db: D1Database, entry: RequestLogEntry): Promise<void> {
  try {
    await executeInsert(db, entry);
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
    await ensureRequestLogsSchema(db);
    await executeInsert(db, entry);
  }
}

/**
 * Schedules a non-blocking D1 request log write via `ctx.waitUntil` when available.
 * Failures are logged to stderr and never propagate to the caller.
 */
export async function scheduleRequestLog(
  db: D1Database | undefined,
  entry: RequestLogEntry,
  ctx?: ExecutionContext,
): Promise<void> {
  if (!db) {
    return;
  }

  const task = insertRequestLog(db, entry).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        level: "error",
        event: "d1_request_log_failed",
        requestId: entry.id,
        error: message,
      }),
    );
  });

  if (ctx) {
    ctx.waitUntil(task);
    return;
  }

  await task;
}

/**
 * Queries recent request logs from D1, optionally filtered by tenant ID.
 */
export async function queryRequestLogs(
  db: D1Database,
  options: { tenantId?: string; limit?: number } = {},
): Promise<RequestLogRow[]> {
  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 50)), 500);

  const runQuery = async (): Promise<RequestLogRow[]> => {
    const statement = options.tenantId
      ? db
          .prepare(
            "SELECT * FROM request_logs WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?",
          )
          .bind(options.tenantId, limit)
      : db.prepare("SELECT * FROM request_logs ORDER BY created_at DESC LIMIT ?").bind(limit);
    const result = await statement.all<RequestLogRow>();
    return result.results ?? [];
  };

  try {
    return await runQuery();
  } catch (error) {
    if (!isMissingTableError(error)) {
      throw error;
    }
    await ensureRequestLogsSchema(db);
    return [];
  }
}
