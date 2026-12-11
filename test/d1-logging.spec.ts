import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type WorkerEnv } from "../src/index";
import {
  estimateCostUsd,
  extractUsageFromBody,
  queryRequestLogs,
} from "../src/logging/d1-logger";

function uniqueTenant(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("D1 request logging pipeline", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("extracts token usage and estimates USD cost from reported cost or model pricing", () => {
    const reported = extractUsageFromBody(
      JSON.stringify({
        id: "gen-1",
        usage: {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cost: 0.00042,
        },
      }),
    );
    expect(reported).toEqual({
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      reportedCostUsd: 0.00042,
    });
    expect(estimateCostUsd("openai/gpt-4o-mini", reported)).toBe(0.00042);

    const computed = extractUsageFromBody(
      JSON.stringify({
        id: "gen-2",
        usage: {
          prompt_tokens: 1_000_000,
          completion_tokens: 500_000,
        },
      }),
    );
    expect(computed.totalTokens).toBe(1_500_000);
    // openai/gpt-4o-mini: $0.15/1M input + $0.60/1M output => 0.15 + 0.30 = 0.45
    expect(estimateCostUsd("openai/gpt-4o-mini", computed)).toBe(0.45);
    // unknown model falls back to default ($0.50/1M input + $1.50/1M output) => 0.50 + 0.75 = 1.25
    expect(estimateCostUsd("custom/unknown-model", computed)).toBe(1.25);
  });

  it("logs cache MISS with cost_usd and subsequent cache HIT with cost_saved_usd", async () => {
    const tenant = uniqueTenant("d1-cache");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return Response.json(
        {
          id: "chatcmpl-d1-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "EdgeGate cached!" } }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 500,
            total_tokens: 1500,
          },
        },
        { status: 200 },
      );
    });

    const payload = {
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: `Say hello ${crypto.randomUUID()}` }],
    };

    const missCtx = createExecutionContext();
    const missResponse = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenant,
        },
        body: JSON.stringify(payload),
      }),
      { ...env, OPENROUTER_API_KEY: "sk-or-test" },
      missCtx,
    );
    await waitOnExecutionContext(missCtx);
    expect(missResponse.status).toBe(200);
    expect(missResponse.headers.get("X-EdgeGate-Cache")).toBe("MISS");
    const missId = missResponse.headers.get("X-EdgeGate-Request-Id")!;

    const hitCtx = createExecutionContext();
    const hitResponse = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenant,
        },
        body: JSON.stringify(payload),
      }),
      { ...env, OPENROUTER_API_KEY: "sk-or-test" },
      hitCtx,
    );
    await waitOnExecutionContext(hitCtx);
    expect(hitResponse.status).toBe(200);
    expect(hitResponse.headers.get("X-EdgeGate-Cache")).toBe("HIT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const hitId = hitResponse.headers.get("X-EdgeGate-Request-Id")!;

    const logs = await queryRequestLogs(env.DB, { tenantId: `tenant:${tenant}`, limit: 10 });
    expect(logs).toHaveLength(2);

    const missLog = logs.find((row) => row.id === missId)!;
    const hitLog = logs.find((row) => row.id === hitId)!;

    expect(missLog).toBeDefined();
    expect(missLog.cache_status).toBe("MISS");
    expect(missLog.model).toBe("openai/gpt-4o-mini");
    expect(missLog.prompt_tokens).toBe(1000);
    expect(missLog.completion_tokens).toBe(500);
    expect(missLog.total_tokens).toBe(1500);
    expect(missLog.cost_usd).toBeCloseTo(0.00045, 8);
    expect(missLog.cost_saved_usd).toBe(0);
    expect(missLog.latency_ms).toBeGreaterThanOrEqual(0);

    expect(hitLog).toBeDefined();
    expect(hitLog.cache_status).toBe("HIT");
    expect(hitLog.model).toBe("openai/gpt-4o-mini");
    expect(hitLog.prompt_tokens).toBe(1000);
    expect(hitLog.completion_tokens).toBe(500);
    expect(hitLog.total_tokens).toBe(1500);
    expect(hitLog.cost_usd).toBe(0);
    expect(hitLog.cost_saved_usd).toBeCloseTo(0.00045, 8);
  });

  it("logs SSE streaming token usage and cost from final stream chunk", async () => {
    const tenant = uniqueTenant("d1-stream");
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('data: {"id":"s1","choices":[{"delta":{"content":"Hi"}}]}\n\n'),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"id":"s1","choices":[],"usage":{"prompt_tokens":200,"completion_tokens":100,"total_tokens":300,"cost":0.00025}}\n\n',
          ),
        );
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      },
    });

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(sseBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );

    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenant,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Stream test" }],
          stream: true,
        }),
      }),
      { ...env, OPENROUTER_API_KEY: "sk-or-test" },
      ctx,
    );

    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain("data: [DONE]");
    await waitOnExecutionContext(ctx);

    const logs = await queryRequestLogs(env.DB, { tenantId: `tenant:${tenant}`, limit: 10 });
    expect(logs).toHaveLength(1);
    expect(logs[0]!.is_streaming).toBe(1);
    expect(logs[0]!.cache_status).toBe("BYPASS");
    expect(logs[0]!.prompt_tokens).toBe(200);
    expect(logs[0]!.completion_tokens).toBe(100);
    expect(logs[0]!.total_tokens).toBe(300);
    expect(logs[0]!.cost_usd).toBe(0.00025);
  });

  it("logs fallback routing metadata and rate limit 429 rejections", async () => {
    const tenant = uniqueTenant("d1-fallback-rl");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ error: { message: "overloaded" } }, { status: 429 }))
      .mockResolvedValueOnce(
        Response.json(
          {
            id: "chatcmpl-fb",
            choices: [{ index: 0, message: { role: "assistant", content: "fallback ok" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
          { status: 200 },
        ),
      );

    const fbCtx = createExecutionContext();
    const fbResp = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenant,
          "X-EdgeGate-Cache": "bypass",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          fallback_models: ["anthropic/claude-3.5-haiku"],
          messages: [{ role: "user", content: "Fallback test" }],
        }),
      }),
      { ...env, OPENROUTER_API_KEY: "sk-or-test", RATE_LIMIT_RPM: "1" },
      fbCtx,
    );
    await waitOnExecutionContext(fbCtx);
    expect(fbResp.status).toBe(200);

    const rlCtx = createExecutionContext();
    const rlResp = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenant,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Should hit 429" }],
        }),
      }),
      { ...env, OPENROUTER_API_KEY: "sk-or-test", RATE_LIMIT_RPM: "1" },
      rlCtx,
    );
    await waitOnExecutionContext(rlCtx);
    expect(rlResp.status).toBe(429);

    const logs = await queryRequestLogs(env.DB, { tenantId: `tenant:${tenant}`, limit: 10 });
    expect(logs).toHaveLength(2);

    const fbLog = logs.find((row) => row.status === 200)!;
    expect(fbLog.primary_model).toBe("openai/gpt-4o-mini");
    expect(fbLog.model).toBe("anthropic/claude-3.5-haiku");
    expect(fbLog.fallback_used).toBe(1);
    expect(fbLog.total_attempts).toBe(2);

    const rlLog = logs.find((row) => row.status === 429)!;
    expect(rlLog.error_code).toBe("rate_limit_exceeded");
    expect(rlLog.cost_usd).toBe(0);
  });

  it("does not fail the proxy response when DB is missing or D1 write fails", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(
        {
          id: "chatcmpl-resilient",
          choices: [{ index: 0, message: { role: "assistant", content: "still works" } }],
          usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
        },
        { status: 200 },
      ),
    );
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const noDbEnv: WorkerEnv = {
      ...env,
      DB: undefined,
      OPENROUTER_API_KEY: "sk-or-test",
    };
    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": uniqueTenant("no-db"),
          "X-EdgeGate-Cache": "bypass",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "No DB" }],
        }),
      }),
      noDbEnv,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(200);

    const failingDb = {
      prepare: () => ({
        bind: () => ({
          run: async () => {
            throw new Error("D1 unavailable");
          },
        }),
      }),
    } as unknown as D1Database;

    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": uniqueTenant("broken-db"),
          "X-EdgeGate-Cache": "bypass",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Broken DB" }],
        }),
      }),
      { ...env, DB: failingDb, OPENROUTER_API_KEY: "sk-or-test" },
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(200);
    expect(consoleErrorSpy).toHaveBeenCalled();
  });
});
