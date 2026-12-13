import type { ProviderRetryInfo } from "../types.js";

export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 8_000;

export interface RetryPolicy {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: DEFAULT_MAX_RETRIES,
  baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
};

/** 429 and 5xx are transient for chat completions; everything else is a client bug or auth problem. */
export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Exponential backoff: 500ms, 1s, 2s, ... capped at `maxDelayMs`. */
export function backoffDelayMs(retry: number, policy: RetryPolicy): number {
  const raw = policy.baseDelayMs * 2 ** Math.max(0, retry - 1);
  return Math.min(raw, policy.maxDelayMs);
}

/** `Retry-After` is either seconds or an HTTP date; return milliseconds, or undefined when unusable. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds * 1000 : undefined;
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  const delta = at - now;
  return delta > 0 ? delta : undefined;
}

export function retryWaitMs(retryAfterMs: number | undefined, retry: number, policy: RetryPolicy): number {
  return retryAfterMs ?? backoffDelayMs(retry, policy);
}

/** Actionable text for the statuses we deliberately do not retry. */
export function explainHttpFailure(status: number, body: string, model: string): string {
  const detail = body.trim().slice(0, 800);
  switch (status) {
    case 400:
      return `provider 400 bad request: ${detail || "(empty body)"} — the request itself is invalid (model name, tool schema, or message shape); not retried`;
    case 401:
      return `provider 401 unauthorized: ${detail || "the API key was rejected"} — check OPENAI_API_KEY and OPENAI_BASE_URL; not retried`;
    case 403:
      return `provider 403 forbidden: ${detail || "the key may not use this model"} — check that model "${model}" is enabled for this key; not retried`;
    case 404:
      return `provider 404 not found: ${detail || "no such endpoint or model"} — check OPENAI_BASE_URL (expects a .../v1 base) and model "${model}"; not retried`;
    default:
      return `provider HTTP ${status}: ${detail || "(empty body)"}`;
  }
}

export function describeRetry(info: ProviderRetryInfo): string {
  const status = info.status !== undefined ? `HTTP ${info.status}` : info.reason;
  return `attempt ${info.attempt} retrying after ${status} in ${info.waitMs}ms`;
}
