import { previewText, TurnFailure } from '../jail/failure';
import { isAuthFailure, SETUP_HINT } from './auth';

/**
 * Classify a `result` event with `is_error: true`. `claude -p` exposes no typed error
 * beyond `api_error_status` (when present) and its own words, so the words decide what the
 * status does not: auth, a used-up subscription window (quota_exhausted, with the reset
 * time when the CLI prints one), rate limits, overload, and network failures.
 */
export function classifyResultError(result: Record<string, unknown>): TurnFailure {
  const message = typeof result.result === 'string' ? result.result.trim() : '';
  const errors = Array.isArray(result.errors)
    ? result.errors.filter((item): item is string => typeof item === 'string')
    : [];
  const text = [message, ...errors].filter(Boolean).join('\n') || 'claude CLI reported an error';
  const evidence = `claude CLI failed: ${previewText(text)}`;
  const status = typeof result.api_error_status === 'number' ? result.api_error_status : undefined;

  if (status === 401 || status === 403 || isAuthFailure(text)) {
    return new TurnFailure(
      'auth',
      `claude CLI is not authenticated: ${previewText(text)}. ${SETUP_HINT}`
    );
  }
  const usageLimit = usageLimitReset(text);
  if (usageLimit) {
    return new TurnFailure(
      'quota_exhausted',
      evidence,
      usageLimit.resetAt ? { resetAt: usageLimit.resetAt } : {}
    );
  }
  if (status === 429 || /rate_limit_error|\b429\b|rate limit/i.test(text)) {
    return new TurnFailure('rate_limited', evidence);
  }
  if (status === 529 || /overloaded/i.test(text)) return new TurnFailure('overloaded', evidence);
  if (
    (status !== undefined && status >= 500) ||
    /API Error: 5\d\d|Request timed out|Connection error|ECONNRESET|ETIMEDOUT|socket hang up/i.test(
      text
    )
  ) {
    return new TurnFailure('transient', evidence);
  }
  return new TurnFailure('unknown', evidence);
}

/**
 * A subscription usage window that is used up: `Claude AI usage limit reached|<epoch>` (the
 * epoch is the reset, in seconds) or `You've hit your limit · resets 3pm`.
 */
export function usageLimitReset(text: string): { resetAt?: string } | undefined {
  const epoch = /usage limit reached\|(\d{9,11})/i.exec(text);
  if (epoch?.[1]) return { resetAt: new Date(Number(epoch[1]) * 1000).toISOString() };
  if (/usage limit reached|hit your limit|limit reached\s*[·∙•-]\s*resets/i.test(text)) return {};
  return undefined;
}
