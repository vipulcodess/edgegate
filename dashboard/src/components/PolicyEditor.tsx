"use client";

import { useMemo, useState } from "react";
import {
  CheckCircle2,
  Gauge,
  RotateCcw,
  Save,
  ShieldCheck,
  ShieldAlert,
} from "lucide-react";
import { validatePolicyDraft } from "@/lib/policy-client";
import type {
  PolicyResponse,
  PolicyUpdatePayload,
  PromptInjectionMode,
} from "@/lib/types";

interface PolicyEditorProps {
  initialPolicy: PolicyResponse;
}

const INJECTION_MODES: {
  value: PromptInjectionMode;
  label: string;
  description: string;
}[] = [
  {
    value: "block",
    label: "Block (403)",
    description: "Reject requests exceeding threshold before upstream forwarding.",
  },
  {
    value: "warn",
    label: "Warn (Audit)",
    description: "Allow request and attach X-EdgeGate-Injection-* warning headers.",
  },
  {
    value: "off",
    label: "Off",
    description: "Bypass prompt-injection heuristics and classifier checks.",
  },
];

function toDraft(policy: PolicyResponse): PolicyUpdatePayload {
  return {
    piiRedactionEnabled: policy.piiRedactionEnabled,
    promptInjectionMode: policy.promptInjectionMode,
    promptInjectionThreshold: policy.promptInjectionThreshold,
    rpmLimit: policy.rpmLimit,
    tpmLimit: policy.tpmLimit,
    monthlyRequestQuota: policy.monthlyRequestQuota,
    monthlyTokenQuota: policy.monthlyTokenQuota,
  };
}

export function PolicyEditor({ initialPolicy }: PolicyEditorProps) {
  const [savedPolicy, setSavedPolicy] = useState<PolicyResponse>(initialPolicy);
  const [draft, setDraft] = useState<PolicyUpdatePayload>(() => toDraft(initialPolicy));
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const validationError = useMemo(() => validatePolicyDraft(draft), [draft]);

  const isDirty = useMemo(() => {
    return (
      draft.piiRedactionEnabled !== savedPolicy.piiRedactionEnabled ||
      draft.promptInjectionMode !== savedPolicy.promptInjectionMode ||
      draft.promptInjectionThreshold !== savedPolicy.promptInjectionThreshold ||
      draft.rpmLimit !== savedPolicy.rpmLimit ||
      draft.tpmLimit !== savedPolicy.tpmLimit ||
      draft.monthlyRequestQuota !== savedPolicy.monthlyRequestQuota ||
      draft.monthlyTokenQuota !== savedPolicy.monthlyTokenQuota
    );
  }, [draft, savedPolicy]);

  const handleSave = async () => {
    if (validationError) {
      setStatusMessage({ type: "error", text: validationError });
      return;
    }

    setSaving(true);
    setStatusMessage(null);
    try {
      const tenantQuery = savedPolicy.tenantId
        ? `?tenantId=${encodeURIComponent(savedPolicy.tenantId)}`
        : "";
      const res = await fetch(`/api/policies${tenantQuery}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });

      const body = (await res.json()) as PolicyResponse | { error?: { message?: string } };
      if (!res.ok) {
        const message =
          "error" in body && body.error?.message
            ? body.error.message
            : "Failed to sync policy to Worker.";
        setStatusMessage({ type: "error", text: message });
        return;
      }

      const nextPolicy = body as PolicyResponse;
      setSavedPolicy(nextPolicy);
      setDraft(toDraft(nextPolicy));
      setStatusMessage({
        type: "success",
        text:
          nextPolicy.source === "worker"
            ? "Policy synced to Worker D1 config."
            : "Policy saved in demo preview (Worker offline).",
      });
    } catch {
      setStatusMessage({ type: "error", text: "Network error while saving policy." });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setSaving(true);
    setStatusMessage(null);
    try {
      const tenantQuery = savedPolicy.tenantId
        ? `?tenantId=${encodeURIComponent(savedPolicy.tenantId)}`
        : "";
      const res = await fetch(`/api/policies${tenantQuery}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        setStatusMessage({ type: "error", text: "Failed to reset policy." });
        return;
      }
      const nextPolicy = (await res.json()) as PolicyResponse;
      setSavedPolicy(nextPolicy);
      setDraft(toDraft(nextPolicy));
      setStatusMessage({
        type: "success",
        text: "Policy reset to Worker defaults.",
      });
    } catch {
      setStatusMessage({ type: "error", text: "Network error while resetting policy." });
    } finally {
      setSaving(false);
    }
  };

  const isDemo = savedPolicy.source === "demo";

  return (
    <section className="space-y-6">
      {/* Sync Header Bar */}
      <div className="flex flex-col gap-3 rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-sm font-semibold text-zinc-100">
              Tenant Policy Configuration
            </h2>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ring-inset ${
                isDemo
                  ? "bg-amber-500/10 text-amber-300 ring-amber-500/30"
                  : "bg-emerald-500/10 text-emerald-300 ring-emerald-500/30"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  isDemo ? "bg-amber-400" : "bg-emerald-400"
                }`}
              />
              {isDemo ? "Demo Preview (Worker offline)" : "Synced to Worker D1"}
            </span>
          </div>
          <p className="mt-1 text-xs text-zinc-400">
            Tenant: <span className="font-mono text-zinc-300">{savedPolicy.tenantId}</span>
            {savedPolicy.isDefault ? " · Using gateway defaults" : " · Custom override active"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleReset}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-zinc-800 disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset defaults
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || !isDirty || Boolean(validationError)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-1.5 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" />
            {saving ? "Syncing..." : "Save & Sync"}
          </button>
        </div>
      </div>

      {validationError && (
        <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-300">
          <ShieldAlert className="h-4 w-4 shrink-0" />
          <span>{validationError}</span>
        </div>
      )}

      {statusMessage && !validationError && (
        <div
          className={`flex items-center gap-2 rounded-lg border px-4 py-2.5 text-xs ${
            statusMessage.type === "success"
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
              : "border-rose-500/30 bg-rose-500/10 text-rose-300"
          }`}
        >
          {statusMessage.type === "success" ? (
            <CheckCircle2 className="h-4 w-4 shrink-0" />
          ) : (
            <ShieldAlert className="h-4 w-4 shrink-0" />
          )}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Two-Column Policy Cards */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Guardrail Rules Card */}
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-5">
          <div className="mb-5 flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-400 ring-1 ring-emerald-500/30">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">Guardrail Rules</h3>
              <p className="text-xs text-zinc-400">
                PII sanitization and prompt-injection enforcement
              </p>
            </div>
          </div>

          <div className="space-y-5">
            {/* PII Redaction Toggle */}
            <div className="flex items-start justify-between gap-4 rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-3.5">
              <div>
                <p className="text-xs font-medium text-zinc-200">PII Redaction Middleware</p>
                <p className="mt-1 text-xs text-zinc-400">
                  Masks emails, phone numbers, API keys, and SSNs before forwarding to OpenRouter.
                </p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={draft.piiRedactionEnabled}
                aria-label="Toggle PII Redaction"
                onClick={() =>
                  setDraft((prev) => ({
                    ...prev,
                    piiRedactionEnabled: !prev.piiRedactionEnabled,
                  }))
                }
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors ${
                  draft.piiRedactionEnabled ? "bg-emerald-500" : "bg-zinc-700"
                }`}
              >
                <span
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow transition ${
                    draft.piiRedactionEnabled ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {/* Prompt Injection Mode */}
            <div>
              <label className="mb-2 block text-xs font-medium text-zinc-200">
                Prompt-Injection Guardrail Mode
              </label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {INJECTION_MODES.map((option) => {
                  const selected = draft.promptInjectionMode === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() =>
                        setDraft((prev) => ({
                          ...prev,
                          promptInjectionMode: option.value,
                        }))
                      }
                      className={`rounded-lg border p-3 text-left transition ${
                        selected
                          ? "border-emerald-500/60 bg-emerald-500/10 text-emerald-200"
                          : "border-zinc-800 bg-zinc-950/60 text-zinc-300 hover:border-zinc-700"
                      }`}
                    >
                      <div className="text-xs font-semibold">{option.label}</div>
                      <div className="mt-1 text-[11px] leading-relaxed text-zinc-400">
                        {option.description}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Prompt Injection Threshold */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <label
                  htmlFor="injection-threshold"
                  className="text-xs font-medium text-zinc-200"
                >
                  Detection Threshold
                </label>
                <span className="font-mono text-xs font-semibold text-emerald-400">
                  {draft.promptInjectionThreshold.toFixed(2)}
                </span>
              </div>
              <input
                id="injection-threshold"
                type="range"
                min={0.1}
                max={1}
                step={0.05}
                value={draft.promptInjectionThreshold}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    promptInjectionThreshold: Number.parseFloat(e.target.value),
                  }))
                }
                className="w-full accent-emerald-500"
              />
              <div className="mt-1 flex justify-between text-[11px] text-zinc-500">
                <span>0.10 (Strict)</span>
                <span>0.65 (Balanced)</span>
                <span>1.00 (Permissive)</span>
              </div>
            </div>
          </div>
        </div>

        {/* Rate-Limit Policy Card */}
        <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-5">
          <div className="mb-5 flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-sky-400 ring-1 ring-sky-500/30">
              <Gauge className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-zinc-100">Rate-Limit Policy</h3>
              <p className="text-xs text-zinc-400">
                Durable Object token-bucket RPM, TPM & monthly quotas
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="rpm-limit" className="mb-1.5 block text-xs font-medium text-zinc-300">
                Requests / Minute (RPM)
              </label>
              <input
                id="rpm-limit"
                type="number"
                min={1}
                max={1000000}
                value={draft.rpmLimit}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    rpmLimit: Number.parseInt(e.target.value || "0", 10),
                  }))
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
              />
            </div>

            <div>
              <label htmlFor="tpm-limit" className="mb-1.5 block text-xs font-medium text-zinc-300">
                Tokens / Minute (TPM)
              </label>
              <input
                id="tpm-limit"
                type="number"
                min={100}
                max={100000000}
                step={1000}
                value={draft.tpmLimit}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    tpmLimit: Number.parseInt(e.target.value || "0", 10),
                  }))
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-emerald-500/60"
              />
            </div>

            <div>
              <label
                htmlFor="monthly-req-quota"
                className="mb-1.5 block text-xs font-medium text-zinc-300"
              >
                Monthly Request Quota (optional)
              </label>
              <input
                id="monthly-req-quota"
                type="number"
                min={1}
                placeholder="Plan default"
                value={draft.monthlyRequestQuota ?? ""}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    monthlyRequestQuota:
                      e.target.value.trim() === ""
                        ? null
                        : Number.parseInt(e.target.value, 10),
                  }))
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500/60"
              />
            </div>

            <div>
              <label
                htmlFor="monthly-tok-quota"
                className="mb-1.5 block text-xs font-medium text-zinc-300"
              >
                Monthly Token Quota (optional)
              </label>
              <input
                id="monthly-tok-quota"
                type="number"
                min={1}
                placeholder="Plan default"
                value={draft.monthlyTokenQuota ?? ""}
                onChange={(e) =>
                  setDraft((prev) => ({
                    ...prev,
                    monthlyTokenQuota:
                      e.target.value.trim() === ""
                        ? null
                        : Number.parseInt(e.target.value, 10),
                  }))
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500/60"
              />
            </div>
          </div>

          <p className="mt-4 text-[11px] leading-relaxed text-zinc-500">
            Changes take effect immediately on <code className="text-zinc-400">/v1/chat/completions</code>{" "}
            and update the Durable Object token-bucket limits and `X-RateLimit-*` headers.
          </p>
        </div>
      </div>
    </section>
  );
}
