import { NextRequest, NextResponse } from "next/server";
import {
  fetchPolicyFromWorker,
  resetPolicyOnWorker,
  updatePolicyOnWorker,
  validatePolicyDraft,
} from "@/lib/policy-client";
import type { PolicyUpdatePayload } from "@/lib/types";

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId")?.trim() || undefined;
  const policy = await fetchPolicyFromWorker(tenantId);
  return NextResponse.json(policy);
}

export async function PUT(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId")?.trim() || undefined;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: { code: "invalid_json", message: "Request body must be valid JSON" } },
      { status: 400 },
    );
  }

  const draft = body as PolicyUpdatePayload;
  const validationError = validatePolicyDraft(draft);
  if (validationError) {
    return NextResponse.json(
      { error: { code: "invalid_policy", message: validationError } },
      { status: 400 },
    );
  }

  try {
    const updated = await updatePolicyOnWorker(draft, tenantId);
    return NextResponse.json(updated);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update policy";
    return NextResponse.json(
      { error: { code: "worker_sync_failed", message } },
      { status: 502 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const tenantId = searchParams.get("tenantId")?.trim() || undefined;
  const reset = await resetPolicyOnWorker(tenantId);
  return NextResponse.json(reset);
}
