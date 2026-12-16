import type {
  ChatCompletionRequest,
  ChatMessage,
  PiiRedactionSummary,
  PiiType,
  WorkerEnv,
} from "../types";

export const PII_PLACEHOLDERS: Record<PiiType, string> = {
  api_key: "[REDACTED_API_KEY]",
  ssn: "[REDACTED_SSN]",
  email: "[REDACTED_EMAIL]",
  phone: "[REDACTED_PHONE]",
};

const PII_TYPE_ORDER: readonly PiiType[] = ["api_key", "ssn", "email", "phone"];

const KNOWN_API_KEY_PATTERN =
  /\b(?:sk-or-v1-[A-Za-z0-9]{16,}|sk-(?:proj-|svcacct-|ant-api\d*-)?[A-Za-z0-9_-]{20,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g;

const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._-]{20,})\b/gi;
const LABELED_API_KEY_PATTERN =
  /\b((?:api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*["']?)([A-Za-z0-9._-]{16,})(["']?)/gi;

const SSN_PATTERN = /\b(?!000|666|9\d{2})\d{3}([- ])(?!00)\d{2}\1(?!0000)\d{4}\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const US_PHONE_PATTERN = /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\b\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g;
const INTL_PHONE_PATTERN =
  /(?<!\w)\+[2-9]\d{0,2}[-.\s]?(?:\(?\d{1,4}\)?[-.\s]?){2,4}\d{2,4}\b/g;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyCounts(): Record<PiiType, number> {
  return {
    api_key: 0,
    ssn: 0,
    email: 0,
    phone: 0,
  };
}

function buildSummary(counts: Record<PiiType, number>): PiiRedactionSummary {
  const detectedTypes = PII_TYPE_ORDER.filter((type) => counts[type] > 0);
  const totalRedactions = detectedTypes.reduce((sum, type) => sum + counts[type], 0);
  return {
    redacted: totalRedactions > 0,
    totalRedactions,
    counts,
    detectedTypes,
  };
}

function countDigits(value: string): number {
  let digits = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      digits++;
    }
  }
  return digits;
}

function redactApiKeys(input: string, counts: Record<PiiType, number>): string {
  let output = input.replace(KNOWN_API_KEY_PATTERN, () => {
    counts.api_key++;
    return PII_PLACEHOLDERS.api_key;
  });

  output = output.replace(BEARER_TOKEN_PATTERN, (_match, prefix: string, token: string) => {
    if (token === PII_PLACEHOLDERS.api_key) {
      return `${prefix}${token}`;
    }
    counts.api_key++;
    return `${prefix}${PII_PLACEHOLDERS.api_key}`;
  });

  output = output.replace(
    LABELED_API_KEY_PATTERN,
    (match, prefix: string, secret: string, suffix: string) => {
      if (secret === PII_PLACEHOLDERS.api_key || secret.startsWith("[REDACTED_")) {
        return match;
      }
      counts.api_key++;
      return `${prefix}${PII_PLACEHOLDERS.api_key}${suffix}`;
    },
  );

  return output;
}

function redactPhones(input: string, counts: Record<PiiType, number>): string {
  let output = input.replace(US_PHONE_PATTERN, (match) => {
    const digits = countDigits(match);
    if (digits < 10 || digits > 11) {
      return match;
    }
    counts.phone++;
    return PII_PLACEHOLDERS.phone;
  });

  output = output.replace(INTL_PHONE_PATTERN, (match) => {
    const digits = countDigits(match);
    if (digits < 7 || digits > 15) {
      return match;
    }
    counts.phone++;
    return PII_PLACEHOLDERS.phone;
  });

  return output;
}

/**
 * Detects and redacts API keys, SSNs, email addresses, and phone numbers in a string.
 */
export function redactPiiText(input: string): {
  text: string;
  summary: PiiRedactionSummary;
} {
  const counts = emptyCounts();
  if (input.length === 0) {
    return { text: input, summary: buildSummary(counts) };
  }

  let output = redactApiKeys(input, counts);

  output = output.replace(SSN_PATTERN, () => {
    counts.ssn++;
    return PII_PLACEHOLDERS.ssn;
  });

  output = output.replace(EMAIL_PATTERN, () => {
    counts.email++;
    return PII_PLACEHOLDERS.email;
  });

  output = redactPhones(output, counts);

  return {
    text: output,
    summary: buildSummary(counts),
  };
}

function mergeCounts(target: Record<PiiType, number>, source: Record<PiiType, number>): void {
  for (const type of PII_TYPE_ORDER) {
    target[type] += source[type];
  }
}

function redactMessageContent(content: unknown, totalCounts: Record<PiiType, number>): unknown {
  if (typeof content === "string") {
    const { text, summary } = redactPiiText(content);
    mergeCounts(totalCounts, summary.counts);
    return text;
  }

  if (Array.isArray(content)) {
    return content.map((part) => {
      if (isPlainObject(part) && typeof part.text === "string") {
        const { text, summary } = redactPiiText(part.text);
        mergeCounts(totalCounts, summary.counts);
        return { ...part, text };
      }
      return part;
    });
  }

  return content;
}

function redactToolCalls(toolCalls: unknown[], totalCounts: Record<PiiType, number>): unknown[] {
  return toolCalls.map((toolCall) => {
    if (!isPlainObject(toolCall) || !isPlainObject(toolCall.function)) {
      return toolCall;
    }
    const fn = toolCall.function;
    if (typeof fn.arguments !== "string") {
      return toolCall;
    }
    const { text, summary } = redactPiiText(fn.arguments);
    mergeCounts(totalCounts, summary.counts);
    return {
      ...toolCall,
      function: {
        ...fn,
        arguments: text,
      },
    };
  });
}

function redactMessage(message: ChatMessage, totalCounts: Record<PiiType, number>): ChatMessage {
  const redacted: ChatMessage = {
    ...message,
    content: redactMessageContent(message.content, totalCounts),
  };

  if (Array.isArray(message.tool_calls)) {
    redacted.tool_calls = redactToolCalls(message.tool_calls, totalCounts);
  }

  return redacted;
}

/**
 * Determines whether PII redaction is enabled for the current request.
 * Header `X-EdgeGate-PII-Redaction` overrides `policyOverride` and `env.PII_REDACTION_ENABLED`; enabled by default.
 */
export function isPiiRedactionEnabled(
  request: Request,
  env: WorkerEnv,
  policyOverride?: boolean,
): boolean {
  const headerValue = request.headers.get("X-EdgeGate-PII-Redaction")?.trim().toLowerCase();
  if (headerValue) {
    if (headerValue === "false" || headerValue === "off" || headerValue === "0") {
      return false;
    }
    if (headerValue === "true" || headerValue === "on" || headerValue === "1") {
      return true;
    }
  }

  if (typeof policyOverride === "boolean") {
    return policyOverride;
  }

  const envValue = env.PII_REDACTION_ENABLED?.trim().toLowerCase();
  if (envValue === "false" || envValue === "off" || envValue === "0") {
    return false;
  }

  return true;
}

/**
 * Returns a cloned ChatCompletionRequest with PII redacted across all messages.
 */
export function redactChatCompletionRequest(payload: ChatCompletionRequest): {
  payload: ChatCompletionRequest;
  summary: PiiRedactionSummary;
} {
  const totalCounts = emptyCounts();
  const redactedMessages = payload.messages.map((msg) => redactMessage(msg, totalCounts));

  return {
    payload: {
      ...payload,
      messages: redactedMessages,
    },
    summary: buildSummary(totalCounts),
  };
}

/**
 * Creates a disabled (no-op) PII redaction summary.
 */
export function createNoopPiiSummary(): PiiRedactionSummary {
  return buildSummary(emptyCounts());
}

/**
 * Attaches PII redaction telemetry headers to an outgoing response.
 */
export function applyPiiHeaders(headers: Headers, summary: PiiRedactionSummary): void {
  headers.set("X-EdgeGate-PII-Redacted", String(summary.redacted));
  if (summary.totalRedactions > 0) {
    headers.set("X-EdgeGate-PII-Count", String(summary.totalRedactions));
    headers.set("X-EdgeGate-PII-Types", summary.detectedTypes.join(","));
  }
}
