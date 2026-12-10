import {
  SELF,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type ErrorPayload, type WorkerEnv } from "../src/index";
import type { AttemptTelemetry } from "../src/types";

describe("Automatic fallback routing & retry telemetry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates fallback_models field in request body", async () => {
    const response = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
        fallback_models: ["anthropic/claude-3.5-haiku", ""],
      }),
    });

    expect(response.status).toBe(400);
    const body = await response.json<ErrorPayload>();
    expect(body.error.code).toBe("invalid_request");
  });

  it("falls back to secondary model on 429 and strips fallback_models from upstream payload", async () => {
    const fallbackPayload = {
      id: "gen-fallback-1",
      object: "chat.completion",
      model: "anthropic/claude-3.5-haiku",
      choices: [{ index: 0, message: { role: "assistant", content: "Fallback reply" } }],
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: "Rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(fallbackPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        fallback_models: ["openai/gpt-4o-mini", "anthropic/claude-3.5-haiku"],
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const firstBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body));
    const secondBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
    expect(firstBody.model).toBe("openai/gpt-4o-mini");
    expect(firstBody.fallback_models).toBeUndefined();
    expect(secondBody.model).toBe("anthropic/claude-3.5-haiku");
    expect(secondBody.fallback_models).toBeUndefined();

    expect(response.status).toBe(200);
    expect(response.headers.get("X-EdgeGate-Model")).toBe("anthropic/claude-3.5-haiku");
    expect(response.headers.get("X-EdgeGate-Attempts")).toBe("2");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("true");

    const telemetry = JSON.parse(
      response.headers.get("X-EdgeGate-Retry-Telemetry") || "[]",
    ) as AttemptTelemetry[];
    expect(telemetry).toHaveLength(2);
    expect(telemetry[0]).toMatchObject({
      attempt: 1,
      model: "openai/gpt-4o-mini",
      status: 429,
      outcome: "retryable_error",
    });
    expect(telemetry[1]).toMatchObject({
      attempt: 2,
      model: "anthropic/claude-3.5-haiku",
      status: 200,
      outcome: "success",
    });
    expect(await response.json()).toEqual(fallbackPayload);
  });

  it("supports header-configured fallback chain across multiple 5xx failures", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("Internal Error", { status: 500 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "gen-3", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
        "X-EdgeGate-Fallback-Models": "google/gemini-2.0-flash-001, meta-llama/llama-3.3-70b-instruct",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Ping" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-EdgeGate-Model")).toBe("meta-llama/llama-3.3-70b-instruct");
    expect(response.headers.get("X-EdgeGate-Attempts")).toBe("3");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("true");
  });

  it("falls back using env.FALLBACK_MODELS when primary fetch throws a network error", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValueOnce(new Error("ETIMEDOUT"))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "gen-env-fallback", choices: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
      FALLBACK_MODELS: "anthropic/claude-3.5-haiku",
    };

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-EdgeGate-Model")).toBe("anthropic/claude-3.5-haiku");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("true");

    const telemetry = JSON.parse(
      response.headers.get("X-EdgeGate-Retry-Telemetry") || "[]",
    ) as AttemptTelemetry[];
    expect(telemetry[0]).toMatchObject({
      attempt: 1,
      model: "openai/gpt-4o-mini",
      status: null,
      outcome: "network_error",
      error: "ETIMEDOUT",
    });
  });

  it("falls back seamlessly for SSE streaming requests when primary returns 429", async () => {
    const encoder = new TextEncoder();
    const sseChunk = 'data: {"id":"stream-2","choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n';
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseChunk));
        controller.close();
      },
    });

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "rate_limit" }), { status: 429 }))
      .mockResolvedValueOnce(
        new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        }),
      );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        fallback_models: ["anthropic/claude-3.5-haiku"],
        messages: [{ role: "user", content: "Stream test" }],
        stream: true,
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("X-EdgeGate-Model")).toBe("anthropic/claude-3.5-haiku");
    expect(response.headers.get("X-EdgeGate-Attempts")).toBe("2");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("true");
    expect(await response.text()).toBe(sseChunk);
  });

  it("does not fall back on non-retryable 400 client errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { message: "Invalid parameter" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        fallback_models: ["anthropic/claude-3.5-haiku"],
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(400);
    expect(response.headers.get("X-EdgeGate-Attempts")).toBe("1");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("false");
  });

  it("returns final upstream error with full telemetry when all models fail", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "overloaded" }), { status: 503 }));

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
        "Cache-Control": "no-cache",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        fallback_models: ["anthropic/claude-3.5-haiku"],
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(response.status).toBe(503);
    expect(response.headers.get("X-EdgeGate-Model")).toBe("anthropic/claude-3.5-haiku");
    expect(response.headers.get("X-EdgeGate-Attempts")).toBe("2");
    expect(response.headers.get("X-EdgeGate-Fallback-Used")).toBe("true");

    const telemetry = JSON.parse(
      response.headers.get("X-EdgeGate-Retry-Telemetry") || "[]",
    ) as AttemptTelemetry[];
    expect(telemetry.map((t) => t.status)).toEqual([429, 503]);
  });
});
