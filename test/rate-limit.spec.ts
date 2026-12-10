import {
  SELF,
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker, { type ErrorPayload, type WorkerEnv } from "../src/index";

function uniqueTenant(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("Durable Object token-bucket rate limiter", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("consumes RPM and TPM tokens and refills proportionally over time", async () => {
    const stub = env.RATE_LIMITER.getByName(uniqueTenant("refill"));
    const t0 = 1_700_000_000_000;

    const first = await stub.consume({
      rpmLimit: 2,
      tpmLimit: 1000,
      estimatedTokens: 300,
      nowMs: t0,
    });
    expect(first.allowed).toBe(true);
    expect(first.remainingRequests).toBe(1);
    expect(first.remainingTokens).toBe(700);

    const second = await stub.consume({
      rpmLimit: 2,
      tpmLimit: 1000,
      estimatedTokens: 300,
      nowMs: t0,
    });
    expect(second.allowed).toBe(true);
    expect(second.remainingRequests).toBe(0);
    expect(second.remainingTokens).toBe(400);

    const blocked = await stub.consume({
      rpmLimit: 2,
      tpmLimit: 1000,
      estimatedTokens: 300,
      nowMs: t0,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("rpm_exceeded");
    expect(blocked.retryAfterSeconds).toBe(30);
    // Remaining tokens should not be deducted on a rejected request.
    expect(blocked.remainingTokens).toBe(400);

    // Advance 30 seconds: 1 RPM token and 500 TPM tokens refill.
    const refilled = await stub.consume({
      rpmLimit: 2,
      tpmLimit: 1000,
      estimatedTokens: 300,
      nowMs: t0 + 30_000,
    });
    expect(refilled.allowed).toBe(true);
    expect(refilled.remainingRequests).toBe(0);
    expect(refilled.remainingTokens).toBe(600);
  });

  it("rejects with tpm_exceeded when token budget is exhausted without consuming RPM", async () => {
    const stub = env.RATE_LIMITER.getByName(uniqueTenant("tpm"));
    const t0 = 1_700_000_100_000;

    const first = await stub.consume({
      rpmLimit: 10,
      tpmLimit: 500,
      estimatedTokens: 400,
      nowMs: t0,
    });
    expect(first.allowed).toBe(true);
    expect(first.remainingRequests).toBe(9);
    expect(first.remainingTokens).toBe(100);

    const blocked = await stub.consume({
      rpmLimit: 10,
      tpmLimit: 500,
      estimatedTokens: 200,
      nowMs: t0,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("tpm_exceeded");
    expect(blocked.remainingRequests).toBe(9);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("isolates token buckets per tenant identity", async () => {
    const stubA = env.RATE_LIMITER.getByName(uniqueTenant("tenant-a"));
    const stubB = env.RATE_LIMITER.getByName(uniqueTenant("tenant-b"));
    const t0 = 1_700_000_200_000;

    const a1 = await stubA.consume({ rpmLimit: 1, tpmLimit: 1000, estimatedTokens: 100, nowMs: t0 });
    expect(a1.allowed).toBe(true);

    const a2 = await stubA.consume({ rpmLimit: 1, tpmLimit: 1000, estimatedTokens: 100, nowMs: t0 });
    expect(a2.allowed).toBe(false);

    const b1 = await stubB.consume({ rpmLimit: 1, tpmLimit: 1000, estimatedTokens: 100, nowMs: t0 });
    expect(b1.allowed).toBe(true);
  });
});

describe("HTTP /v1/chat/completions rate limiting & X-RateLimit-* headers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("attaches standard X-RateLimit-* headers to successful proxy responses", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            id: "chatcmpl-rl-1",
            model: "openai/gpt-4o-mini",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );

    const tenantId = uniqueTenant("http-ok");
    const response = await SELF.fetch("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
        "X-EdgeGate-Tenant-Id": tenantId,
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
        max_tokens: 100,
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("X-RateLimit-Limit")).toBe("60");
    expect(response.headers.get("X-RateLimit-Remaining")).toBe("59");
    expect(Number(response.headers.get("X-RateLimit-Reset"))).toBeGreaterThan(0);

    expect(response.headers.get("X-RateLimit-Limit-Requests")).toBe("60");
    expect(response.headers.get("X-RateLimit-Remaining-Requests")).toBe("59");
    expect(response.headers.get("X-RateLimit-Reset-Requests")).toMatch(/^\d+s$/);

    expect(response.headers.get("X-RateLimit-Limit-Tokens")).toBe("100000");
    expect(Number(response.headers.get("X-RateLimit-Remaining-Tokens"))).toBeLessThan(100000);
    expect(response.headers.get("X-RateLimit-Reset-Tokens")).toMatch(/^\d+s$/);
  });

  it("returns 429 rate_limit_exceeded with Retry-After when RPM limit is exceeded", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(
        JSON.stringify({
          id: "chatcmpl-rl-rpm",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
      RATE_LIMIT_RPM: "2",
      RATE_LIMIT_TPM: "50000",
      CACHE_TTL_SECONDS: "0",
    };
    const tenantId = uniqueTenant("http-rpm");

    const send = async () => {
      const request = new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenantId,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Ping" }],
          max_tokens: 50,
        }),
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(request, testEnv, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };

    const res1 = await send();
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-RateLimit-Remaining-Requests")).toBe("1");

    const res2 = await send();
    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-RateLimit-Remaining-Requests")).toBe("0");

    const res3 = await send();
    expect(res3.status).toBe(429);
    expect(res3.headers.get("X-RateLimit-Limit-Requests")).toBe("2");
    expect(res3.headers.get("X-RateLimit-Remaining-Requests")).toBe("0");
    expect(Number(res3.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    const body = await res3.json<ErrorPayload>();
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.message).toContain("RPM");
    // Upstream should only be called for the 2 allowed requests.
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("returns 429 rate_limit_exceeded when TPM limit is exceeded", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ id: "chatcmpl-rl-tpm", choices: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const testEnv: WorkerEnv = {
      ...env,
      OPENROUTER_API_KEY: "sk-or-env-key",
      RATE_LIMIT_RPM: "100",
      RATE_LIMIT_TPM: "500",
    };
    const tenantId = uniqueTenant("http-tpm");

    const sendWithMaxTokens = async (maxTokens: number) => {
      const request = new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EdgeGate-Tenant-Id": tenantId,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: maxTokens,
        }),
      });
      const ctx = createExecutionContext();
      const res = await worker.fetch(request, testEnv, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };

    const res1 = await sendWithMaxTokens(400);
    expect(res1.status).toBe(200);

    const res2 = await sendWithMaxTokens(200);
    expect(res2.status).toBe(429);
    expect(res2.headers.get("X-RateLimit-Limit-Tokens")).toBe("500");
    expect(Number(res2.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);

    const body = await res2.json<ErrorPayload>();
    expect(body.error.code).toBe("rate_limit_exceeded");
    expect(body.error.message).toContain("TPM");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
