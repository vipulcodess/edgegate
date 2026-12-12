import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PII_PLACEHOLDERS,
  redactChatCompletionRequest,
  redactPiiText,
} from "../src/guardrails/pii";
import worker, { type WorkerEnv } from "../src/index";
import type { ChatCompletionRequest } from "../src/types";

describe("PII detection & redaction middleware", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("redacts emails, phone numbers, API keys, and SSNs in text", () => {
    const input = [
      "Contact alice.smith@example.com or +1 (555) 234-5678.",
      "SSN: 123-45-6789.",
      "OpenRouter key: sk-or-v1-abcdef1234567890abcdef.",
      "GitHub token: ghp_1234567890abcdefghij1234567890.",
      "Release date 2026-12-12 and version 1.2.3.4 should remain.",
    ].join(" ");

    const { text, summary } = redactPiiText(input);

    expect(text).toContain(PII_PLACEHOLDERS.email);
    expect(text).toContain(PII_PLACEHOLDERS.phone);
    expect(text).toContain(PII_PLACEHOLDERS.ssn);
    expect(text).toContain(PII_PLACEHOLDERS.api_key);
    expect(text).not.toContain("alice.smith@example.com");
    expect(text).not.toContain("234-5678");
    expect(text).not.toContain("123-45-6789");
    expect(text).not.toContain("sk-or-v1-");
    expect(text).not.toContain("ghp_");
    expect(text).toContain("2026-12-12");
    expect(text).toContain("1.2.3.4");

    expect(summary.redacted).toBe(true);
    expect(summary.counts).toEqual({
      api_key: 2,
      ssn: 1,
      email: 1,
      phone: 1,
    });
    expect(summary.totalRedactions).toBe(5);
    expect(summary.detectedTypes).toEqual(["api_key", "ssn", "email", "phone"]);
  });

  it("redacts international phones, AWS/Google keys, Bearer tokens, and ignores invalid SSNs", () => {
    const input = [
      "Call +44 20 7946 0958.",
      "AWS AKIAIOSFODNN7EXAMPLE.",
      "Bearer my-super-secret-jwt-token-value-12345",
      "Invalid SSN 000-12-3456 and 900-12-3456.",
    ].join(" ");

    const { text, summary } = redactPiiText(input);

    expect(text).toContain(PII_PLACEHOLDERS.phone);
    expect(text).toContain(`AWS ${PII_PLACEHOLDERS.api_key}.`);
    expect(text).toContain(`Bearer ${PII_PLACEHOLDERS.api_key}`);
    expect(text).toContain("000-12-3456");
    expect(text).toContain("900-12-3456");
    expect(summary.counts.ssn).toBe(0);
    expect(summary.counts.api_key).toBe(2);
    expect(summary.counts.phone).toBe(1);
  });

  it("redacts multimodal message parts and tool_calls without mutating original request", () => {
    const original: ChatCompletionRequest = {
      model: "openai/gpt-4o-mini",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Email bob@acme.org, phone 555-867-5309" },
            { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "lookup_user",
                arguments: '{"ssn":"123-45-6789","api_key":"sk-proj-1234567890abcdefghij"}',
              },
            },
          ],
        },
      ],
    };

    const { payload, summary } = redactChatCompletionRequest(original);

    expect(summary.redacted).toBe(true);
    expect(summary.totalRedactions).toBe(4);
    expect(summary.detectedTypes).toEqual(["api_key", "ssn", "email", "phone"]);

    const redactedParts = payload.messages[0]?.content as Array<{ type: string; text?: string }>;
    expect(redactedParts[0]?.text).toBe(
      `Email ${PII_PLACEHOLDERS.email}, phone ${PII_PLACEHOLDERS.phone}`,
    );
    expect(redactedParts[1]).toEqual({
      type: "image_url",
      image_url: { url: "https://example.com/cat.png" },
    });

    const toolArgs = (
      payload.messages[1]?.tool_calls?.[0] as { function: { arguments: string } }
    ).function.arguments;
    expect(toolArgs).toBe(
      `{"ssn":"${PII_PLACEHOLDERS.ssn}","api_key":"${PII_PLACEHOLDERS.api_key}"}`,
    );

    // Original object remains untouched
    const origParts = original.messages[0]?.content as Array<{ type: string; text?: string }>;
    expect(origParts[0]?.text).toContain("bob@acme.org");
  });

  it("redacts PII before upstream OpenRouter forwarding and sets response headers", async () => {
    let forwardedBody: ChatCompletionRequest | null = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      forwardedBody = JSON.parse(String(init?.body)) as ChatCompletionRequest;
      return new Response(
        JSON.stringify({
          id: "gen-pii-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Received safely." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const ctx = createExecutionContext();
    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
        "X-EdgeGate-Cache": "bypass",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [
          {
            role: "user",
            content:
              "My email is jane@example.com, SSN 123-45-6789, phone 415-555-0199, key sk-proj-abcdefghijklmnop1234",
          },
        ],
      }),
    });

    const response = await worker.fetch(request, env as unknown as WorkerEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("X-EdgeGate-PII-Redacted")).toBe("true");
    expect(response.headers.get("X-EdgeGate-PII-Count")).toBe("4");
    expect(response.headers.get("X-EdgeGate-PII-Types")).toBe("api_key,ssn,email,phone");

    expect(forwardedBody).not.toBeNull();
    const forwardedText = String(forwardedBody!.messages[0]?.content);
    expect(forwardedText).not.toContain("jane@example.com");
    expect(forwardedText).not.toContain("123-45-6789");
    expect(forwardedText).not.toContain("415-555-0199");
    expect(forwardedText).not.toContain("sk-proj-");
    expect(forwardedText).toContain(PII_PLACEHOLDERS.email);
    expect(forwardedText).toContain(PII_PLACEHOLDERS.ssn);
    expect(forwardedText).toContain(PII_PLACEHOLDERS.phone);
    expect(forwardedText).toContain(PII_PLACEHOLDERS.api_key);
  });

  it("sets X-EdgeGate-PII-Redacted=false when no PII is detected", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "gen-clean-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Hello!" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const ctx = createExecutionContext();
    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
        "X-EdgeGate-Cache": "bypass",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Explain Cloudflare Workers in one sentence." }],
      }),
    });

    const response = await worker.fetch(request, env as unknown as WorkerEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("X-EdgeGate-PII-Redacted")).toBe("false");
    expect(response.headers.get("X-EdgeGate-PII-Count")).toBeNull();
    expect(response.headers.get("X-EdgeGate-PII-Types")).toBeNull();
  });

  it("allows disabling PII redaction via header or env.PII_REDACTION_ENABLED", async () => {
    let forwardedText = "";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as ChatCompletionRequest;
      forwardedText = String(body.messages[0]?.content);
      return new Response(
        JSON.stringify({
          id: "gen-bypass-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const ctx = createExecutionContext();
    const request = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
        "X-EdgeGate-Cache": "bypass",
        "X-EdgeGate-PII-Redaction": "off",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Keep test@example.com unredacted" }],
      }),
    });

    const response = await worker.fetch(request, env as unknown as WorkerEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(forwardedText).toBe("Keep test@example.com unredacted");
    expect(response.headers.get("X-EdgeGate-PII-Redacted")).toBe("false");

    const envDisabled: WorkerEnv = {
      ...(env as unknown as WorkerEnv),
      PII_REDACTION_ENABLED: "false",
    };
    const ctx2 = createExecutionContext();
    const request2 = new Request("https://edgegate.local/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-or-test-key",
        "X-EdgeGate-Cache": "bypass",
      },
      body: JSON.stringify({
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: "Keep env@example.com unredacted" }],
      }),
    });

    const response2 = await worker.fetch(request2, envDisabled, ctx2);
    await waitOnExecutionContext(ctx2);

    expect(response2.status).toBe(200);
    expect(forwardedText).toBe("Keep env@example.com unredacted");
  });

  it("redacts PII before KV cache key computation and preserves PII headers on cache HIT", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "gen-cache-pii",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Cached safely." } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    const uniquePrefix = crypto.randomUUID();
    const tenantHeader = `tenant-pii-${uniquePrefix}`;

    const ctx1 = createExecutionContext();
    const res1 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-or-test-key",
          "X-EdgeGate-Tenant": tenantHeader,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: `${uniquePrefix} email alice@example.com` }],
        }),
      }),
      env as unknown as WorkerEnv,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);

    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-EdgeGate-Cache")).toBe("MISS");
    expect(res1.headers.get("X-EdgeGate-PII-Redacted")).toBe("true");
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Different email in same template redacts to identical prompt -> cache HIT
    const ctx2 = createExecutionContext();
    const res2 = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-or-test-key",
          "X-EdgeGate-Tenant": tenantHeader,
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: `${uniquePrefix} email bob@example.com` }],
        }),
      }),
      env as unknown as WorkerEnv,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);

    expect(res2.status).toBe(200);
    expect(res2.headers.get("X-EdgeGate-Cache")).toBe("HIT");
    expect(res2.headers.get("X-EdgeGate-PII-Redacted")).toBe("true");
    expect(res2.headers.get("X-EdgeGate-PII-Types")).toBe("email");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
