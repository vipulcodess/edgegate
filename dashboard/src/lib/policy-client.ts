import type {
  PolicyResponse,
  PolicyUpdatePayload,
  TenantPolicyConfig,
} from "./types";

const DEFAULT_WORKER_URL = "http://127.0.0.1:8787";

export function buildDemoPolicy(tenantId = "org_acme_prod"): PolicyResponse {
  return {
    tenantId,
    piiRedactionEnabled: true,
    promptInjectionMode: "block",
    promptInjectionThreshold: 0.65,
    rpmLimit: 60,
    tpmLimit: 100_000,
    monthlyRequestQuota: null,
    monthlyTokenQuota: null,
    updatedAt: Date.now(),
    isDefault: true,
    source: "demo",
  };
}

export function validatePolicyDraft(draft: PolicyUpdatePayload): string | null {
  if (typeof draft.piiRedactionEnabled !== "boolean") {
    return "PII redaction toggle must be a boolean.";
  }
  if (
    draft.promptInjectionMode !== "block" &&
    draft.promptInjectionMode !== "warn" &&
    draft.promptInjectionMode !== "off"
  ) {
    return "Prompt injection mode must be block, warn, or off.";
  }
  if (
    typeof draft.promptInjectionThreshold !== "number" ||
    !Number.isFinite(draft.promptInjectionThreshold) ||
    draft.promptInjectionThreshold < 0.1 ||
    draft.promptInjectionThreshold > 1
  ) {
    return "Prompt injection threshold must be between 0.10 and 1.00.";
  }
  if (
    typeof draft.rpmLimit !== "number" ||
    !Number.isInteger(draft.rpmLimit) ||
    draft.rpmLimit < 1 ||
    draft.rpmLimit > 1_000_000
  ) {
    return "RPM limit must be an integer between 1 and 1,000,000.";
  }
  if (
    typeof draft.tpmLimit !== "number" ||
    !Number.isInteger(draft.tpmLimit) ||
    draft.tpmLimit < 100 ||
    draft.tpmLimit > 100_000_000
  ) {
    return "TPM limit must be an integer between 100 and 100,000,000.";
  }
  if (
    draft.monthlyRequestQuota !== null &&
    (typeof draft.monthlyRequestQuota !== "number" ||
      !Number.isInteger(draft.monthlyRequestQuota) ||
      draft.monthlyRequestQuota < 1)
  ) {
    return "Monthly request quota must be empty or a positive integer.";
  }
  if (
    draft.monthlyTokenQuota !== null &&
    (typeof draft.monthlyTokenQuota !== "number" ||
      !Number.isInteger(draft.monthlyTokenQuota) ||
      draft.monthlyTokenQuota < 1)
  ) {
    return "Monthly token quota must be empty or a positive integer.";
  }
  return null;
}

function getWorkerRequestContext(tenantId?: string): {
  url: string;
  headers: Record<string, string>;
} {
  const baseUrl = (process.env.EDGEGATE_API_URL || DEFAULT_WORKER_URL).replace(/\/+$/, "");
  const query = new URLSearchParams();
  if (tenantId?.trim()) {
    query.set("tenantId", tenantId.trim());
  }
  const suffix = query.toString() ? `?${query.toString()}` : "";

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const apiKey = process.env.EDGEGATE_API_KEY?.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  return { url: `${baseUrl}/v1/policies${suffix}`, headers };
}

export async function fetchPolicyFromWorker(tenantId?: string): Promise<PolicyResponse> {
  const { url, headers } = getWorkerRequestContext(tenantId);
  try {
    const res = await fetch(url, {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Worker returned ${res.status}`);
    }
    const data = (await res.json()) as TenantPolicyConfig;
    return { ...data, source: "worker" };
  } catch {
    return buildDemoPolicy(tenantId?.trim() || "org_acme_prod");
  }
}

export async function updatePolicyOnWorker(
  payload: PolicyUpdatePayload,
  tenantId?: string,
): Promise<PolicyResponse> {
  const { url, headers } = getWorkerRequestContext(tenantId);
  try {
    const res = await fetch(url, {
      method: "PUT",
      headers,
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      const errorBody = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      throw new Error(errorBody?.error?.message || `Worker returned ${res.status}`);
    }
    const data = (await res.json()) as TenantPolicyConfig;
    return { ...data, source: "worker" };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Worker returned")) {
      throw error;
    }
    return {
      ...buildDemoPolicy(tenantId?.trim() || "org_acme_prod"),
      ...payload,
      updatedAt: Date.now(),
      isDefault: false,
      source: "demo",
    };
  }
}

export async function resetPolicyOnWorker(tenantId?: string): Promise<PolicyResponse> {
  const { url, headers } = getWorkerRequestContext(tenantId);
  try {
    const res = await fetch(url, {
      method: "DELETE",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      throw new Error(`Worker returned ${res.status}`);
    }
    const data = (await res.json()) as TenantPolicyConfig;
    return { ...data, source: "worker" };
  } catch {
    return buildDemoPolicy(tenantId?.trim() || "org_acme_prod");
  }
}
