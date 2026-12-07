import { SELF, createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker, { type ErrorPayload, type HealthPayload, type ServiceInfoPayload } from "../src/index";

describe("EdgeGate Worker", () => {
  it("responds with service metadata on GET /", async () => {
    const request = new Request("https://edgegate.local/");
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");

    const body = await response.json<ServiceInfoPayload>();
    expect(body).toEqual({
      name: "edgegate",
      version: "0.1.0",
      status: "ok",
      endpoints: ["/health", "/v1/chat/completions"],
    });
  });

  it("responds with health status on GET /health via SELF.fetch", async () => {
    const response = await SELF.fetch("https://edgegate.local/health");

    expect(response.status).toBe(200);
    const body = await response.json<HealthPayload>();
    expect(body.status).toBe("ok");
    expect(body.service).toBe("edgegate");
    expect(body.environment).toBe("development");
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });

  it("returns 405 with Allow header for non-GET methods on /health", async () => {
    const response = await SELF.fetch("https://edgegate.local/health", {
      method: "POST",
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");

    const body = await response.json<ErrorPayload>();
    expect(body).toEqual({
      error: {
        code: "method_not_allowed",
        message: "Method POST not allowed",
      },
    });
  });

  it("returns 404 for unknown routes", async () => {
    const response = await SELF.fetch("https://edgegate.local/v1/unknown");

    expect(response.status).toBe(404);
    const body = await response.json<ErrorPayload>();
    expect(body).toEqual({
      error: {
        code: "not_found",
        message: "Route /v1/unknown not found",
      },
    });
  });
});
