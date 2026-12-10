import type { ProviderFailure, ProviderFailureClass } from '@archon/provider-contract';

/**
 * A turn failure the plugin has classified. Thrown anywhere inside a turn; the provider's
 * turn loop turns it into one failed `result` (with `isError` and `failure`) and `settled`.
 * `evidence` is shown to the operator: keep the vendor's own words, never a credential.
 */
export class TurnFailure extends Error {
  readonly failureClass: ProviderFailureClass;
  readonly evidence: string;
  readonly resetAt: string | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(
    failureClass: ProviderFailureClass,
    evidence: string,
    extra: { resetAt?: string; retryAfterMs?: number } = {}
  ) {
    super(evidence);
    this.name = 'TurnFailure';
    this.failureClass = failureClass;
    this.evidence = evidence.trim() || failureClass;
    this.resetAt = extra.resetAt;
    this.retryAfterMs = extra.retryAfterMs;
  }

  toFailure(): ProviderFailure {
    const failure: ProviderFailure = { class: this.failureClass, evidence: this.evidence };
    if (this.resetAt !== undefined) failure.resetAt = this.resetAt;
    if (this.retryAfterMs !== undefined) failure.retryAfterMs = this.retryAfterMs;
    return failure;
  }
}

/** The operator's setup must change before a retry can help. */
export function misconfigured(evidence: string): TurnFailure {
  return new TurnFailure('misconfigured', evidence);
}

/** Longest evidence kept from vendor output, so a failure stays readable. */
const EVIDENCE_MAX_CHARS = 2000;

export function previewText(text: string, max = EVIDENCE_MAX_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}...`;
}
