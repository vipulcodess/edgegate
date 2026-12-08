import type { AttemptTelemetry, RoutingTelemetry } from "../types";

/**
 * Parses a comma-separated list of fallback model identifiers.
 */
export function parseModelList(raw: string | null | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Resolves the ordered, deduplicated list of models to try for a request.
 * Precedence for fallbacks: request body -> X-EdgeGate-Fallback-Models header -> env.FALLBACK_MODELS.
 */
export function resolveModelChain(
  primaryModel: string,
  requestFallbacks: string[] | undefined,
  headerFallbacks: string | null,
  envFallbacks: string | undefined,
): string[] {
  const normalizedPrimary = primaryModel.trim();

  let configuredFallbacks: string[];
  if (requestFallbacks !== undefined) {
    configuredFallbacks = requestFallbacks.map((m) => m.trim()).filter((m) => m.length > 0);
  } else if (headerFallbacks !== null && headerFallbacks.trim().length > 0) {
    configuredFallbacks = parseModelList(headerFallbacks);
  } else {
    configuredFallbacks = parseModelList(envFallbacks);
  }

  const seen = new Set<string>([normalizedPrimary]);
  const chain = [normalizedPrimary];

  for (const candidate of configuredFallbacks) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      chain.push(candidate);
    }
  }

  return chain;
}

/**
 * Returns true when an upstream HTTP status warrants falling back to a secondary model.
 */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * Builds the routing telemetry summary from individual attempt records.
 */
export function buildRoutingTelemetry(
  requestId: string,
  primaryModel: string,
  selectedModel: string,
  attempts: AttemptTelemetry[],
  totalLatencyMs: number,
): RoutingTelemetry {
  return {
    requestId,
    primaryModel,
    selectedModel,
    fallbackUsed: attempts.length > 1 && selectedModel !== primaryModel,
    totalAttempts: attempts.length,
    totalLatencyMs,
    attempts,
  };
}

/**
 * Attaches retry and routing telemetry headers to an outgoing response.
 */
export function applyTelemetryHeaders(headers: Headers, telemetry: RoutingTelemetry): void {
  headers.set("X-EdgeGate-Model", telemetry.selectedModel);
  headers.set("X-EdgeGate-Attempts", String(telemetry.totalAttempts));
  headers.set("X-EdgeGate-Fallback-Used", String(telemetry.fallbackUsed));
  headers.set("X-EdgeGate-Retry-Telemetry", JSON.stringify(telemetry.attempts));
}

/**
 * Emits structured routing telemetry when fallback routing or retries occurred.
 */
export function logRoutingTelemetry(telemetry: RoutingTelemetry): void {
  if (telemetry.totalAttempts <= 1) {
    return;
  }

  const lastAttempt = telemetry.attempts[telemetry.attempts.length - 1];
  const succeeded = lastAttempt?.outcome === "success";

  console.info(
    JSON.stringify({
      level: succeeded ? "info" : "warn",
      event: "chat_completion_routing",
      requestId: telemetry.requestId,
      primaryModel: telemetry.primaryModel,
      selectedModel: telemetry.selectedModel,
      fallbackUsed: telemetry.fallbackUsed,
      totalAttempts: telemetry.totalAttempts,
      totalLatencyMs: telemetry.totalLatencyMs,
      attempts: telemetry.attempts,
    }),
  );
}
