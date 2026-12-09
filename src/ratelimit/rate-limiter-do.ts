import { DurableObject } from "cloudflare:workers";
import type { RateLimitConsumeInput, RateLimitResult, WorkerEnv } from "../types";

const WINDOW_MS = 60_000;

interface BucketRow {
  [key: string]: SqlStorageValue;
  rpm_tokens: number;
  tpm_tokens: number;
  last_refill_ms: number;
}

/**
 * Per-tenant token-bucket rate limiter backed by Durable Object SQLite storage.
 * Tracks both requests-per-minute (RPM) and tokens-per-minute (TPM).
 */
export class RateLimiterDO extends DurableObject<WorkerEnv> {
  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS token_buckets (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          rpm_tokens REAL NOT NULL,
          tpm_tokens REAL NOT NULL,
          last_refill_ms INTEGER NOT NULL
        )
      `);
    });
  }

  async consume(input: RateLimitConsumeInput): Promise<RateLimitResult> {
    const rpmLimit = Math.max(1, Math.floor(input.rpmLimit));
    const tpmLimit = Math.max(1, Math.floor(input.tpmLimit));
    const estimatedTokens = Math.max(0, Math.ceil(input.estimatedTokens));
    const nowMs = input.nowMs ?? Date.now();

    const rpmRefillPerMs = rpmLimit / WINDOW_MS;
    const tpmRefillPerMs = tpmLimit / WINDOW_MS;

    const rows = this.ctx.storage.sql
      .exec<BucketRow>("SELECT rpm_tokens, tpm_tokens, last_refill_ms FROM token_buckets WHERE id = 1")
      .toArray();

    let rpmTokens: number;
    let tpmTokens: number;

    if (rows.length === 0) {
      rpmTokens = rpmLimit;
      tpmTokens = tpmLimit;
    } else {
      const row = rows[0]!;
      const elapsedMs = Math.max(0, nowMs - row.last_refill_ms);
      rpmTokens = Math.min(rpmLimit, row.rpm_tokens + elapsedMs * rpmRefillPerMs);
      tpmTokens = Math.min(tpmLimit, row.tpm_tokens + elapsedMs * tpmRefillPerMs);
    }

    const hasRpm = rpmTokens >= 1;
    const hasTpm = tpmTokens >= estimatedTokens;

    if (hasRpm && hasTpm) {
      rpmTokens -= 1;
      tpmTokens -= estimatedTokens;

      this.persistBuckets(rpmTokens, tpmTokens, nowMs);

      return {
        allowed: true,
        limitRequests: rpmLimit,
        remainingRequests: Math.floor(rpmTokens),
        resetRequestsMs: computeResetMs(rpmTokens, rpmLimit, rpmRefillPerMs),
        limitTokens: tpmLimit,
        remainingTokens: Math.floor(tpmTokens),
        resetTokensMs: computeResetMs(tpmTokens, tpmLimit, tpmRefillPerMs),
        retryAfterSeconds: 0,
        nowMs,
      };
    }

    // Persist refilled state without deducting when rate-limited.
    this.persistBuckets(rpmTokens, tpmTokens, nowMs);

    const rpmWaitMs = hasRpm ? 0 : (1 - rpmTokens) / rpmRefillPerMs;
    const tpmWaitMs = hasTpm
      ? 0
      : estimatedTokens > tpmLimit
        ? WINDOW_MS
        : (estimatedTokens - tpmTokens) / tpmRefillPerMs;
    const retryAfterMs = Math.max(rpmWaitMs, tpmWaitMs);

    return {
      allowed: false,
      limitRequests: rpmLimit,
      remainingRequests: Math.floor(rpmTokens),
      resetRequestsMs: computeResetMs(rpmTokens, rpmLimit, rpmRefillPerMs),
      limitTokens: tpmLimit,
      remainingTokens: Math.floor(tpmTokens),
      resetTokensMs: computeResetMs(tpmTokens, tpmLimit, tpmRefillPerMs),
      retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
      nowMs,
      reason: !hasRpm ? "rpm_exceeded" : "tpm_exceeded",
    };
  }

  async reset(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM token_buckets WHERE id = 1");
  }

  private persistBuckets(rpmTokens: number, tpmTokens: number, nowMs: number): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO token_buckets (id, rpm_tokens, tpm_tokens, last_refill_ms)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         rpm_tokens = excluded.rpm_tokens,
         tpm_tokens = excluded.tpm_tokens,
         last_refill_ms = excluded.last_refill_ms`,
      rpmTokens,
      tpmTokens,
      nowMs,
    );
  }
}

function computeResetMs(remaining: number, limit: number, refillPerMs: number): number {
  const deficit = Math.max(0, limit - remaining);
  if (deficit === 0 || refillPerMs <= 0) {
    return 0;
  }
  return Math.ceil(deficit / refillPerMs);
}
