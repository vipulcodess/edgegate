import {
  SELF,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type ErrorPayload, type WorkerEnv } from "../src/index";

describe("POST /v1/chat/completions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns 405 with Allow: POST for non-POST requests", async () => {
    const response = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "GET",
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("POST");

    const body = await response.json<ErrorPayload>();
    expect(body).toEqual({
      error: {
        code: "method_not_allowed",
        message: "Method GET not allowed",
      },
    });
  });

  it("returns 401 when no API key is configured or provided", async () => {
    const response = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    expect(response.status).toBe(401);
    const body = await response.json<ErrorPayload>();
    expect(body.error.code).toBe("unauthorized");
  });

  it("validates JSON body and required OpenAI fields", async () => {
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer sk-or-test-key",
    };

    const invalidJsonRes = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers,
      body: "{not-json",
    });
    expect(invalidJsonRes.status).toBe(400);
    expect((await invalidJsonRes.json<ErrorPayload>()).error.code).toBe("invalid_json");

    const missingModelRes = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] }),
    });
    expect(missingModelRes.status).toBe(400);
    expect((await missingModelRes.json<ErrorPayload>()).error.code).toBe("invalid_request");

    const emptyMessagesRes = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "openai/gpt-4o-mini", messages: [] }),
    });
    expect(emptyMessagesRes.status).toBe(400);
    expect((await emptyMessagesRes.json<ErrorPayload>()).error.code).toBe("invalid_request");

    const badStreamRes = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hi" }],
        stream: "yes",
      }),
    });
    expect(badStreamRes.status).toBe(400);
    expect((await badStreamRes.json<ErrorPayload>()).error.code).toBe("invalid_request");
  });

  it("forwards non-streaming chat completion requests to OpenRouter", async () => {
    const upstreamPayload = {
      id: "gen-123",
      object: "chat.completion",
      model: "openai/gpt-4o-mini",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Hello from OpenRouter!" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(upstreamPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
    };

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
        temperature: 0.2,
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, testEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [upstreamUrl, upstreamInit] = fetchSpy.mock.calls[0]!;
    expect(upstreamUrl).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(upstreamInit?.method).toBe("POST");
    const forwardedHeaders = new Headers(upstreamInit?.headers);
    expect(forwardedHeaders.get("authorization")).toBe("Bearer sk-or-env-key");
    expect(forwardedHeaders.get("content-type")).toBe("application/json");
    expect(forwardedHeaders.get("x-title")).toBe("edgegate");
    expect(JSON.parse(String(upstreamInit?.body))).toEqual({
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0.2,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("X-EdgeGate-Upstream")).toBe("openrouter");
    expect(response.headers.get("X-EdgeGate-Request-Id")).toBeTruthy();

    const body = await response.json<typeof upstreamPayload>();
    expect(body).toEqual(upstreamPayload);
  });

  it("streams SSE chunks from OpenRouter when stream is true", async () => {
    const encoder = new TextEncoder();
    const sseChunks = [
      ": OPENROUTER PROCESSING\n\n",
      'data: {"id":"gen-stream-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello"}}]}\n\n',
      'data: {"id":"gen-stream-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":" world"}}]}\n\n',
      "data: [DONE]\n\n",
    ];

    const upstreamStream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(upstreamStream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      }),
    );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Say hello world" }],
        stream: true,
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const forwardedHeaders = new Headers(fetchSpy.mock.calls[0]?.[1]?.headers);
    expect(forwardedHeaders.get("authorization")).toBe("Bearer sk-or-client-key");
    expect(forwardedHeaders.get("accept")).toBe("text/event-stream");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    expect(response.headers.get("x-edgegate-upstream")).toBe("openrouter");
    expect(response.headers.get("x-edgegate-request-id")).toBeTruthy();

    const text = await response.text();
    expect(text).toBe(sseChunks.join(""));
  });

  it("passes through upstream error status and body even when stream is true", async () => {
    const upstreamError = {
      error: { message: "Rate limit exceeded", code: 429 },
    };

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(upstreamError), {
        status: 429,
        headers: { "content-type": "application/json" },
      }),
    );

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
        stream: true,
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(429);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-edgegate-upstream")).toBe("openrouter");
    expect(await response.json()).toEqual(upstreamError);
  });

  it("returns 502 upstream_error when OpenRouter fetch throws", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("ECONNRESET"));

    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-client-key",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(502);
    expect(response.headers.get("x-edgegate-request-id")).toBeTruthy();
    const body = await response.json<ErrorPayload>();
    expect(body.error.code).toBe("upstream_error");
  });
});
