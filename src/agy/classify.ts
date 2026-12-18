import { TurnFailure } from '../jail/failure';

/**
 * How a finished AGY run is classified. AGY has no structured result channel apart from its
 * `AGY_ERROR: {json}` stderr line, so some checks read its text; each one keeps the vendor's
 * words as evidence.
 */

/**
 * Accept AGY's bootstrap fallback when it later resolves the pin. AGY logs
 * `Model ID <id> not in local config, defaulting to ...` before it authenticates (the jailed
 * HOME has no cached model list yet), then resolves the pin for real about two seconds
 * later. Treating the bootstrap line alone as a downgrade failed run 670d7c62 after it had
 * produced a correct result:
 *
 *   21:58:04.417  Model ID gemini-3.6-flash-medium not in local config, defaulting to CCPA
 *   21:58:06.423  Resolving model gemini-3.6-flash-medium
 *
 * A genuine downgrade shows the fallback with no later resolution of that id.
 */
export function assertModelPinHonoured(model: string, transcriptLog: string): void {
  if (!transcriptLog.includes('not in local config, defaulting to')) return;
  if (transcriptLog.includes(`Resolving model ${model}`)) return;
  const line = transcriptLog
    .split('\n')
    .find(entry => entry.includes('not in local config, defaulting to'));
  throw new TurnFailure(
    'misconfigured',
    `AGY did not honour requested model ${model}; the model pin was not honoured. ${line?.trim() ?? ''}`
  );
}

const AUTH_SIGNATURES = [
  'not logged in',
  'not logged into antigravity',
  'authentication required',
  'authentication interrupted',
  'please sign in',
  'sign in to antigravity',
  'google sign-in',
];

export const AGY_AUTH_HINT =
  'AGY is not logged in. Run `agy` once in a terminal and complete Google Sign-In, then ' +
  'verify with `agy models`; a jailed run authenticates only from the seeded token file ' +
  '(assistants.agy.oauthTokenPath, default ~/.gemini/antigravity-cli/antigravity-oauth-token ' +
  'or, from AGY 1.6, antigravity-oauth-token-unified).';

/** The first output line that says AGY is not logged in. */
export function agyAuthFailureLine(text: string): string | undefined {
  return text.split('\n').find(line => {
    const normalized = line.toLowerCase();
    return AUTH_SIGNATURES.some(signature => normalized.includes(signature));
  });
}

/**
 * Gemini's content filter, as the fork's engine matched it on node output
 * (`PROVIDER_REFUSAL_PATTERNS` in `packages/workflows/src/dag-executor.ts`).
 */
const REFUSAL_PATTERNS: readonly RegExp[] = [
  /prompt could not be submitted/i,
  /Generative AI Prohibited Use policy/i,
];
const REFUSAL_MAX_CHARS = 2000;

/** True for a short reply that is only the content filter's refusal. */
export function isAgyRefusal(output: string): boolean {
  const trimmed = output.trim();
  if (trimmed === '' || trimmed.length > REFUSAL_MAX_CHARS) return false;
  return REFUSAL_PATTERNS.some(pattern => pattern.test(trimmed));
}

interface AgyErrorPayload {
  short_error?: unknown;
  status?: unknown;
  error_code?: unknown;
  retryable?: unknown;
}

/** The structured `AGY_ERROR: {...}` line AGY prints on a backend error, if any. */
export function parseAgyError(text: string): { raw: string; payload: AgyErrorPayload } | undefined {
  for (const line of text.split('\n')) {
    const index = line.indexOf('AGY_ERROR:');
    if (index < 0) continue;
    const raw = line.slice(index + 'AGY_ERROR:'.length).trim();
    try {
      const value: unknown = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return { raw, payload: value as AgyErrorPayload };
      }
    } catch {
      // Not JSON: fall through to the next line.
    }
  }
  return undefined;
}

/** `Resets in 42s` / `Resets in 2h33m58s` as seconds. */
export function parseResetSeconds(text: string): number | undefined {
  const match = /Resets in ((?:\d+h)?(?:\d+m)?(?:\d+s)?)/.exec(text);
  if (!match?.[1]) return undefined;
  let seconds = 0;
  for (const [, amount, unit] of match[1].matchAll(/(\d+)([hms])/g)) {
    seconds += Number(amount) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1);
  }
  return seconds > 0 ? seconds : undefined;
}

/**
 * Classify AGY's backend error, if its output carries one: quota (429 /
 * `RESOURCE_EXHAUSTED`) is `quota_exhausted` with `resetAt` when AGY says when it resets;
 * `UNAUTHENTICATED` (401) is `auth`; another retryable error is `transient`.
 */
export function classifyAgyError(text: string, now = Date.now()): TurnFailure | undefined {
  const structured = parseAgyError(text);
  if (structured) {
    const { payload, raw } = structured;
    const shortError = typeof payload.short_error === 'string' ? payload.short_error : raw;
    const status = typeof payload.status === 'string' ? payload.status : '';
    const code = typeof payload.error_code === 'number' ? payload.error_code : undefined;
    if (code === 429 || status === 'RESOURCE_EXHAUSTED') {
      const seconds = parseResetSeconds(shortError);
      return new TurnFailure('quota_exhausted', `AGY_ERROR ${shortError}`, {
        ...(seconds !== undefined ? { resetAt: new Date(now + seconds * 1000).toISOString() } : {}),
      });
    }
    if (code === 401 || status === 'UNAUTHENTICATED') {
      return new TurnFailure('auth', `AGY_ERROR ${shortError}. ${AGY_AUTH_HINT}`);
    }
    if (payload.retryable === true) return new TurnFailure('transient', `AGY_ERROR ${shortError}`);
    return new TurnFailure('unknown', `AGY_ERROR ${shortError}`);
  }
  const quotaLine = text
    .split('\n')
    .find(line => line.includes('RESOURCE_EXHAUSTED') || line.includes('(code 429)'));
  if (quotaLine) return new TurnFailure('quota_exhausted', quotaLine.trim());
  return undefined;
}
