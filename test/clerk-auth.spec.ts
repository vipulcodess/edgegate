import {
  createExecutionContext,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearJwksCache } from "../src/auth/clerk";
import worker, { type ErrorPayload, type WorkerEnv } from "../src/index";
import { scheduleRequestLog } from "../src/logging/d1-logger";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toPemSpki(spkiBuffer: ArrayBuffer): string {
  const bytes = new Uint8Array(spkiBuffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const base64 = btoa(binary);
  const lines = base64.match(/.{1,64}/g) ?? [base64];
  return `-----BEGIN PUBLIC KEY-----\n${lines.join("\n")}\n-----END PUBLIC KEY-----`;
}

async function createRsaKeyPair(): Promise<{
  privateKey: CryptoKey;
  publicPem: string;
  publicJwk: JsonWebKey & { kid?: string; alg?: string; use?: string };
}> {
  const keyPair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const spki = (await crypto.subtle.exportKey("spki", keyPair.publicKey)) as ArrayBuffer;
  const jwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey;
  return {
    privateKey: keyPair.privateKey,
    publicPem: toPemSpki(spki),
    publicJwk: { ...jwk, kid: "test-kid-1", alg: "RS256", use: "sig" },
  };
}

async function signJwt(
  privateKey: CryptoKey,
  claims: Record<string, unknown>,
  headerOverrides: Record<string, unknown> = {},
): Promise<string> {
  const header = { alg: "RS256", typ: "JWT", kid: "test-kid-1", ...headerOverrides };
  const enc = new TextEncoder();
  const headerPart = toBase64Url(enc.encode(JSON.stringify(header)));
  const payloadPart = toBase64Url(enc.encode(JSON.stringify(claims)));
  const signingInput = enc.encode(`${headerPart}.${payloadPart}`);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signingInput);
  return `${headerPart}.${payloadPart}.${toBase64Url(new Uint8Array(signature))}`;
}

describe("Clerk Auth, Orgs, API Keys & Plan-Tier Quotas", () => {
  afterEach(() => {
    clearJwksCache();
    vi.restoreAllMocks();
  });

  it("verifies Clerk RS256 JWTs, provisions org tenant, and returns /v1/auth/me", async () => {
    const { privateKey, publicPem } = await createRsaKeyPair();
    const orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
    const userId = `user_${crypto.randomUUID().slice(0, 8)}`;
    const nowSec = Math.floor(Date.now() / 1000);

    const jwt = await signJwt(privateKey, {
      sub: userId,
      iss: "https://clerk.edgegate.dev",
      azp: "https://app.edgegate.dev",
      exp: nowSec + 300,
      nbf: nowSec - 10,
      o: { id: orgId, rol: "admin", slg: "acme-ai" },
      pla: "o:pro",
    });

    const testEnv: WorkerEnv = {
      ...env,
      CLERK_JWT_KEY: publicPem,
      CLERK_ISSUER: "https://clerk.edgegate.dev",
      CLERK_AUTHORIZED_PARTIES: "https://app.edgegate.dev",
    };

    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request("https://edgegate.local/v1/auth/me", {
        method: "GET",
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      testEnv,
      ctx,
    );
    await waitOnExecutionContext(ctx);

    expect(res.status).toBe(200);
    const body = await res.json<{
      userId: string;
      orgId: string;
      orgRole: string;
      tenantId: string;
      planTier: string;
      quotas: { rpmLimit: number; monthlyRequestQuota: number; maxApiKeys: number };
    }>();

    expect(body.userId).toBe(userId);
    expect(body.orgId).toBe(orgId);
    expect(body.orgRole).toBe("admin");
    expect(body.tenantId).toBe(`org:${orgId}`);
    expect(body.planTier).toBe("pro");
    expect(body.quotas.rpmLimit).toBe(120);
    expect(body.quotas.monthlyRequestQuota).toBe(50_000);
    expect(body.quotas.maxApiKeys).toBe(10);
  });

  it("verifies Clerk JWT via JWKS URL and rejects expired tokens", async () => {
    const { privateKey, publicJwk } = await createRsaKeyPair();
    const nowSec = Math.floor(Date.now() / 1000);
    const validJwt = await signJwt(privateKey, {
      sub: "user_jwks_1",
      exp: nowSec + 300,
    });
    const expiredJwt = await signJwt(privateKey, {
      sub: "user_jwks_1",
      exp: nowSec - 60,
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ keys: [publicJwk] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const testEnv: WorkerEnv = {
      ...env,
      CLERK_JWKS_URL: "https://clerk.example.com/.well-known/jwks.json",
    };

    const ctx1 = createExecutionContext();
    const okRes = await worker.fetch(
      new Request("https://edgegate.local/v1/auth/me", {
        headers: { Authorization: `Bearer ${validJwt}` },
      }),
      testEnv,
      ctx1,
    );
    await waitOnExecutionContext(ctx1);
    expect(okRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const ctx2 = createExecutionContext();
    const expiredRes = await worker.fetch(
      new Request("https://edgegate.local/v1/auth/me", {
        headers: { Authorization: `Bearer ${expiredJwt}` },
      }),
      testEnv,
      ctx2,
    );
    await waitOnExecutionContext(ctx2);
    expect(expiredRes.status).toBe(401);
    expect((await expiredRes.json<ErrorPayload>()).error.code).toBe("invalid_token");
  });

  it("enforces org admin role, plan maxApiKeys limit, and key revocation", async () => {
    const { privateKey, publicPem } = await createRsaKeyPair();
    const orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
    const nowSec = Math.floor(Date.now() / 1000);

    const adminJwt = await signJwt(privateKey, {
      sub: "user_admin",
      org_id: orgId,
      org_role: "org:admin",
      exp: nowSec + 300,
    });
    const memberJwt = await signJwt(privateKey, {
      sub: "user_member",
      org_id: orgId,
      org_role: "org:member",
      exp: nowSec + 300,
    });

    const testEnv: WorkerEnv = {
      ...env,
      CLERK_JWT_KEY: publicPem,
    };

    // Non-admin member cannot issue API keys
    const memberCtx = createExecutionContext();
    const memberRes = await worker.fetch(
      new Request("https://edgegate.local/v1/api-keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${memberJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Should Fail" }),
      }),
      testEnv,
      memberCtx,
    );
    await waitOnExecutionContext(memberCtx);
    expect(memberRes.status).toBe(403);
    expect((await memberRes.json<ErrorPayload>()).error.code).toBe("forbidden");

    // Free plan allows max 2 active API keys
    const createdIds: string[] = [];
    for (let i = 1; i <= 2; i += 1) {
      const ctx = createExecutionContext();
      const res = await worker.fetch(
        new Request("https://edgegate.local/v1/api-keys", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${adminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: `Key ${i}` }),
        }),
        testEnv,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status).toBe(201);
      const data = await res.json<{ apiKey: string; key: { id: string; keyPrefix: string } }>();
      expect(data.apiKey).toMatch(/^eg_test_[a-f0-9]+$/);
      expect(data.apiKey.startsWith(data.key.keyPrefix)).toBe(true);
      createdIds.push(data.key.id);
    }

    // 3rd key fails on free plan
    const limitCtx = createExecutionContext();
    const limitRes = await worker.fetch(
      new Request("https://edgegate.local/v1/api-keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Key 3" }),
      }),
      testEnv,
      limitCtx,
    );
    await waitOnExecutionContext(limitCtx);
    expect(limitRes.status).toBe(403);
    expect((await limitRes.json<ErrorPayload>()).error.code).toBe("api_key_limit_reached");

    // List keys
    const listCtx = createExecutionContext();
    const listRes = await worker.fetch(
      new Request("https://edgegate.local/v1/api-keys", {
        headers: { Authorization: `Bearer ${adminJwt}` },
      }),
      testEnv,
      listCtx,
    );
    await waitOnExecutionContext(listCtx);
    expect(listRes.status).toBe(200);
    const listed = await listRes.json<{ keys: Array<{ id: string }> }>();
    expect(listed.keys).toHaveLength(2);

    // Revoke first key
    const revokeCtx = createExecutionContext();
    const revokeRes = await worker.fetch(
      new Request(`https://edgegate.local/v1/api-keys/${createdIds[0]}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminJwt}` },
      }),
      testEnv,
      revokeCtx,
    );
    await waitOnExecutionContext(revokeCtx);
    expect(revokeRes.status).toBe(200);
    expect(await revokeRes.json()).toEqual({ revoked: true, id: createdIds[0] });
  });

  it("authenticates /v1/chat/completions with issued API key, applies plan rate limits, and blocks revoked keys", async () => {
    const { privateKey, publicPem } = await createRsaKeyPair();
    const orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const adminJwt = await signJwt(privateKey, {
      sub: "user_proxy_admin",
      org_id: orgId,
      org_role: "org:admin",
      exp: nowSec + 300,
    });

    const testEnv: WorkerEnv = {
      ...env,
      CLERK_JWT_KEY: publicPem,
      OPENROUTER_API_KEY: "sk-or-upstream-secret",
      EDGEGATE_REQUIRE_AUTH: "true",
    };

    // Issue API key
    const issueCtx = createExecutionContext();
    const issueRes = await worker.fetch(
      new Request("https://edgegate.local/v1/api-keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Production Gateway" }),
      }),
      testEnv,
      issueCtx,
    );
    await waitOnExecutionContext(issueCtx);
    const { apiKey, key } = await issueRes.json<{ apiKey: string; key: { id: string } }>();

    // Legacy OpenRouter key is rejected when EDGEGATE_REQUIRE_AUTH=true
    const legacyCtx = createExecutionContext();
    const legacyRes = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: "Bearer sk-or-legacy",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Hello" }],
        }),
      }),
      testEnv,
      legacyCtx,
    );
    await waitOnExecutionContext(legacyCtx);
    expect(legacyRes.status).toBe(401);

    // Valid EdgeGate API key forwards to OpenRouter with upstream key and applies free plan (20 RPM)
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "gen-auth-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Hi!" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const chatCtx = createExecutionContext();
    const chatRes = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Hello" }],
        }),
      }),
      testEnv,
      chatCtx,
    );
    await waitOnExecutionContext(chatCtx);

    expect(chatRes.status).toBe(200);
    expect(chatRes.headers.get("X-EdgeGate-Plan")).toBe("free");
    expect(chatRes.headers.get("X-EdgeGate-Tenant-Id")).toBe(`org:${orgId}`);
    expect(chatRes.headers.get("X-RateLimit-Limit")).toBe("20");
    expect(chatRes.headers.get("X-EdgeGate-Quota-Requests-Limit")).toBe("1000");

    const [, upstreamInit] = fetchSpy.mock.calls[0]!;
    expect(new Headers(upstreamInit?.headers).get("Authorization")).toBe(
      "Bearer sk-or-upstream-secret",
    );

    // Revoke key and verify subsequent call returns 401
    const revokeCtx = createExecutionContext();
    await worker.fetch(
      new Request(`https://edgegate.local/v1/api-keys/${key.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${adminJwt}` },
      }),
      testEnv,
      revokeCtx,
    );
    await waitOnExecutionContext(revokeCtx);

    const revokedChatCtx = createExecutionContext();
    const revokedChatRes = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Hello again" }],
        }),
      }),
      testEnv,
      revokedChatCtx,
    );
    await waitOnExecutionContext(revokedChatCtx);
    expect(revokedChatRes.status).toBe(401);
    expect((await revokedChatRes.json<ErrorPayload>()).error.code).toBe("invalid_api_key");
  });

  it("enforces monthly plan-tier request quota and allows upgrading plan via /v1/billing/plan", async () => {
    const { privateKey, publicPem } = await createRsaKeyPair();
    const orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
    const tenantId = `org:${orgId}`;
    const nowSec = Math.floor(Date.now() / 1000);
    const adminJwt = await signJwt(privateKey, {
      sub: "user_quota_admin",
      org_id: orgId,
      org_role: "org:admin",
      exp: nowSec + 300,
    });

    const testEnv: WorkerEnv = {
      ...env,
      CLERK_JWT_KEY: publicPem,
      OPENROUTER_API_KEY: "sk-or-upstream-secret",
    };

    // Issue API key
    const issueCtx = createExecutionContext();
    const issueRes = await worker.fetch(
      new Request("https://edgegate.local/v1/api-keys", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "Quota Key" }),
      }),
      testEnv,
      issueCtx,
    );
    await waitOnExecutionContext(issueCtx);
    const { apiKey } = await issueRes.json<{ apiKey: string }>();

    // Set a tight monthlyRequestQuota override of 1 on the free plan
    const planCtx = createExecutionContext();
    const patchRes = await worker.fetch(
      new Request("https://edgegate.local/v1/billing/plan", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ planTier: "free", monthlyRequestQuota: 1 }),
      }),
      testEnv,
      planCtx,
    );
    await waitOnExecutionContext(planCtx);
    expect(patchRes.status).toBe(200);

    // Log 1 completed request in D1 for this tenant in the current month
    await scheduleRequestLog(env.DB, {
      id: crypto.randomUUID(),
      createdAt: Date.now(),
      tenantId,
      primaryModel: "openai/gpt-4o-mini",
      model: "openai/gpt-4o-mini",
      cacheStatus: "MISS",
      status: 200,
      latencyMs: 50,
      promptTokens: 10,
      completionTokens: 10,
      totalTokens: 20,
      costUsd: 0.0001,
      costSavedUsd: 0,
      fallbackUsed: false,
      totalAttempts: 1,
      isStreaming: false,
      errorCode: null,
    });

    // Next request should be rejected with 429 quota_exceeded
    const blockedCtx = createExecutionContext();
    const blockedRes = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Over quota" }],
        }),
      }),
      testEnv,
      blockedCtx,
    );
    await waitOnExecutionContext(blockedCtx);
    expect(blockedRes.status).toBe(429);
    expect((await blockedRes.json<ErrorPayload>()).error.code).toBe("quota_exceeded");
    expect(blockedRes.headers.get("X-EdgeGate-Quota-Requests-Remaining")).toBe("0");

    // Upgrade to pro with higher quota and verify request succeeds
    const upgradeCtx = createExecutionContext();
    const upgradeRes = await worker.fetch(
      new Request("https://edgegate.local/v1/billing/plan", {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${adminJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ planTier: "pro", monthlyRequestQuota: 50000 }),
      }),
      testEnv,
      upgradeCtx,
    );
    await waitOnExecutionContext(upgradeCtx);
    expect(upgradeRes.status).toBe(200);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: "gen-pro-1",
          model: "openai/gpt-4o-mini",
          choices: [{ index: 0, message: { role: "assistant", content: "Upgraded!" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );

    const proCtx = createExecutionContext();
    const proRes = await worker.fetch(
      new Request("https://edgegate.local/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openai/gpt-4o-mini",
          messages: [{ role: "user", content: "Now on Pro" }],
        }),
      }),
      testEnv,
      proCtx,
    );
    await waitOnExecutionContext(proCtx);
    expect(proRes.status).toBe(200);
    expect(proRes.headers.get("X-EdgeGate-Plan")).toBe("pro");
    expect(proRes.headers.get("X-RateLimit-Limit")).toBe("120");
  });
});
