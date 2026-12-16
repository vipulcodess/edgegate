import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDemoPolicy,
  fetchPolicyFromWorker,
  resetPolicyOnWorker,
  updatePolicyOnWorker,
  validatePolicyDraft,
} from "./policy-client";

describe("policy-client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("validates policy drafts and catches out-of-range inputs", () => {
    expect(
      validatePolicyDraft({
        piiRedactionEnabled: true,
        promptInjectionMode: "block",
        promptInjectionThreshold: 0.65,
        rpmLimit: 60,
        tpmLimit: 100_000,
        monthlyRequestQuota: null,
        monthlyTokenQuota: null,
      }),
    ).toBeNull();

    expect(
      validatePolicyDraft({
        piiRedactionEnabled: true,
        promptInjectionMode: "block",
        promptInjectionThreshold: 0.05,
        rpmLimit: 60,
        tpmLimit: 100_000,
        monthlyRequestQuota: null,
        monthlyTokenQuota: null,
      }),
    ).toContain("threshold");

    expect(
      validatePolicyDraft({
        piiRedactionEnabled: true,
        promptInjectionMode: "warn",
        promptInjectionThreshold: 0.7,
        rpmLimit: 0,
        tpmLimit: 100_000,
        monthlyRequestQuota: null,
        monthlyTokenQuota: null,
      }),
    ).toContain("RPM");
  });

  it("falls back to demo policy when Worker is unreachable", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("ECONNREFUSED"));

    const policy = await fetchPolicyFromWorker("org_test");
    expect(policy.source).toBe("demo");
    expect(policy.tenantId).toBe("org_test");
    expect(policy.piiRedactionEnabled).toBe(true);
  });

  it("syncs policy updates and resets with the Worker API", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({
          tenantId: "org_live",
          piiRedactionEnabled: false,
          promptInjectionMode: "warn",
          promptInjectionThreshold: 0.75,
          rpmLimit: 120,
          tpmLimit: 250_000,
          monthlyRequestQuota: 10_000,
          monthlyTokenQuota: null,
          updatedAt: 1700000000000,
          isDefault: false,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          ...buildDemoPolicy("org_live"),
          source: undefined,
        }),
      );

    const updated = await updatePolicyOnWorker(
      {
        piiRedactionEnabled: false,
        promptInjectionMode: "warn",
        promptInjectionThreshold: 0.75,
        rpmLimit: 120,
        tpmLimit: 250_000,
        monthlyRequestQuota: 10_000,
        monthlyTokenQuota: null,
      },
      "org_live",
    );

    expect(updated.source).toBe("worker");
    expect(updated.rpmLimit).toBe(120);
    expect(updated.promptInjectionMode).toBe("warn");
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("/v1/policies?tenantId=org_live"),
      expect.objectContaining({ method: "PUT" }),
    );

    const reset = await resetPolicyOnWorker("org_live");
    expect(reset.source).toBe("worker");
    expect(reset.isDefault).toBe(true);
  });
});
