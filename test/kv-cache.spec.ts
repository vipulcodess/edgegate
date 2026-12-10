import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computePromptCacheKey,
  getCachedChatResponse,
  putCachedChatResponse,
  resolveCacheTtlSeconds,
} from "../src/cache/kv-cache";
import worker, { type WorkerEnv } from "../src/index";

function uniqueTenant(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("KV request-response cache", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("normalizes whitespace, role casing, and object key order in prompt hashing", async () => {
    const first = await computePromptCacheKey(
      {
        model: "openai/gpt-4o-mini",
        messages: [
          { role: "SYSTEM", content: "  You   are   helpful. \n" },
          {
            role: "User",
            content: [{ type: "text", text: "  Summarize   this   text  " }],
          },
        ],
        temperature: 0.2,
        response_format: { type: "json_object", strict: true } as unknown,
        fallback_models: ["anthropic/claude-3.5-haiku"],
        user: "user-1",
      },
      "tenant:alpha",
    );

    const second = await computePromptCacheKey(
      {
        model: " openai/gpt-4o-mini ",
        messages: [
          { role: "system", content: "You are helpful." },
          {
            role: "user",
            content: [{ text: "Summarize this text", type: "text" }],
          },
        ],
        temperature: 0.2,
        response_format: { strict: true, type: "json_object" } as unknown,
        fallback_models: ["google/gemini-2.0-flash-001"],
        stream: true,
        user: "user-2",
      },
      "tenant:alpha",
    );

    expect(first.hash).toBe(second.hash);
    expect(first.key).toBe(second.key);

    const differentModel = await computePromptCacheKey(
      {
        model: "anthropic/claude-3.5-haiku",
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: [{ type: "text", text: "Summarize this text" }] },
        ],
        temperature: 0.2,
      },
      "tenant:alpha",
    );

    const differentTenant = await computePromptCacheKey(
      {
        model: "openai/gpt-4o-mini",
        messages: [
          { role: "system", content: "You are helpful." },
          { role: "user", content: [{ type: "text", text: "Summarize this text" }] },
        ],
        temperature: 0.2,
      },
      "tenant:beta",
    );

    expect(differentModel.hash).not.toBe(first.hash);
    expect(differentTenant.key).not.toBe(first.key);
  });

  it("resolves TTL with header > env > default precedence and enforces logical expiration", async () => {
    const baseReq = new Request("https://edgegate.local/v1/chat/completions", { method: "POST" });
    expect(resolveCacheTtlSeconds(baseReq, { ...env, CACHE_TTL_SECONDS: undefined })).toBe(3600);
    expect(resolveCacheTtlSeconds(baseReq, { ...env, CACHE_TTL_SECONDS: "900" })).toBe(900);

    const headerReq = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: { "X-EdgeGate-Cache-TTL": "120" },
    });
    expect(resolveCacheTtlSeconds(headerReq, { ...env, CACHE_TTL_SECONDS: "900" })).toBe(120);

    const zeroHeaderReq = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: { "X-EdgeGate-Cache-TTL": "0" },
    });
    expect(resolveCacheTtlSeconds(zeroHeaderReq, env)).toBe(0);

    const key = `edgegate:test:${crypto.randomUUID()}`;
    const t0 = 1_700_000_000_000;
    await putCachedChatResponse(env.CACHE_KV, key, {
      body: JSON.stringify({ ok: true }),
      status: 200,
      contentType: "application/json",
      model: "openai/gpt-4o-mini",
      cachedAt: t0,
      ttlSeconds: 10,
    });

    const fresh = await getCachedChatResponse(env.CACHE_KV, key, t0 + 5_000);
    expect(fresh).not.toBeNull();
    expect(fresh?.body).toBe(JSON.stringify({ ok: true }));

    const expired = await getCachedChatResponse(env.CACHE_KV, key, t0 + 10_000);
    expect(expired).toBeNull();
  });

  it("caches successful responses in KV and serves normalized prompt hits without calling upstream", async () => {
    const upstreamPayload = {
      id: "gen-cache-1",
      object: "chat.completion",
      model: "openai/gpt-4o-mini",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "Edge caching reduces latency." },
          finish_reason: "stop",
        },
      ],
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify(upstreamPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
      CACHE_TTL_SECONDS: "1800",
    };
    const tenantId = uniqueTenant("cache-hit");

    const req1 = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-EdgeGate-Tenant-Id": tenantId,
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Explain edge caching" }],
        temperature: 0,
      }),
    });

    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(req1, testEnv, ctx1);
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-EdgeGate-Cache")).toBe("MISS");
    expect(res1.headers.get("X-EdgeGate-Cache-TTL")).toBe("1800");
    expect(res1.headers.get("X-EdgeGate-Upstream")).toBe("openrouter");
    expect(await res1.json()).toEqual(upstreamPayload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Second request has extra whitespace and different role casing -> normalized cache HIT.
    const req2 = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-EdgeGate-Tenant-Id": tenantId,
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "USER", content: "  Explain   edge\n  caching  " }],
        temperature: 0,
      }),
    });

    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(req2, testEnv, ctx2);
    await waitOnExecutionContext(ctx2);

    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-EdgeGate-Cache")).toBe("HIT");
    expect(res2.headers.get("X-EdgeGate-Cache-Key")).toBe(
      res1.headers.get("X-EdgeGate-Cache-Key"),
    );
    expect(res2.headers.get("X-EdgeGate-Upstream")).toBe("cache");
    expect(res2.headers.get("X-EdgeGate-Model")).toBe("openai/gpt-4o-mini");
    expect(await res2.json()).toEqual(upstreamPayload);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Different tenant should not receive the first tenant's cached response.
    const reqOtherTenant = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-EdgeGate-Tenant-Id": uniqueTenant("cache-other"),
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Explain edge caching" }],
        temperature: 0,
      }),
    });

    const ctx3 = createExecutionContext();
    const res3 = await worker.fetch(reqOtherTenant, testEnv, ctx3);
    await waitOnExecutionContext(ctx3);

    expect(res3.status).toBe(200);
    expect(res3.headers.get("X-EdgeGate-Cache")).toBe("MISS");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("bypasses cache on Cache-Control: no-cache, stream: true, or TTL=0, and does not cache 5xx errors", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "upstream_down" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "recovered" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: "bypassed" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response("data: [DONE]\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      );

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
    };
    const tenantId = uniqueTenant("cache-bypass");
    const payload = {
      model: "openai/gpt-4o-mini",
      messages: [{ role: "user", content: "Bypass test" }],
    };

    // 1. Upstream 500 should not be cached.
    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EdgeGate-Tenant-Id": tenantId },
        body: JSON.stringify(payload),
      }),
      testEnv,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(res1.status).toBe(500);

    // 2. Subsequent request should still be a MISS and reach upstream.
    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EdgeGate-Tenant-Id": tenantId },
        body: JSON.stringify(payload),
      }),
      testEnv,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-EdgeGate-Cache")).toBe("MISS");

    // 3. Cache-Control: no-cache should bypass cache.
    const ctx3 = createExecutionContext();
    const res3 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenantId,
          "Cache-Control": "no-cache",
        },
        body: JSON.stringify(payload),
      }),
      testEnv,
      ctx3,
    );
    await waitOnExecutionContext(ctx3);
    expect(res3.status).toBe(200);
    expect(res3.headers.get("X-EdgeGate-Cache")).toBe("BYPASS");

    // 4. Streaming requests should bypass cache.
    const ctx4 = createExecutionContext();
    const res4 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EdgeGate-Tenant-Id": tenantId },
        body: JSON.stringify({ ...payload, stream: true }),
      }),
      testEnv,
      ctx4,
    );
    await waitOnExecutionContext(ctx4);
    expect(res4.status).toBe(200);
    expect(res4.headers.get("X-EdgeGate-Cache")).toBe("BYPASS");
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });
});
