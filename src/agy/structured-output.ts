import { jsonrepair } from 'jsonrepair';

/**
 * Best-effort structured output, ported from the fork's shared/structured-output.ts: AGY has
 * no JSON mode, so the prompt asks for a bare JSON object and the reply is parsed leniently.
 */
export function augmentPromptForJsonSchema(
  prompt: string,
  schema: Record<string, unknown>
): string {
  return `${prompt}

---

CRITICAL: Respond with ONLY a JSON object matching the schema below. No prose before or after the JSON. No markdown code fences. Just the raw JSON object as your final message.

Schema:
${JSON.stringify(schema, null, 2)}`;
}

/**
 * Parse a reply as one JSON object: whitespace and code fences stripped (tier 1), a prose
 * preamble skipped to the first `{` (tier 2), then a structural repair of an object-shaped
 * region (tier 3). Anything else, including a top-level array, is `undefined`.
 */
export function tryParseStructuredOutput(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?\s*```\s*$/, '')
    .trim();
  const tier1 = tryJsonParseObject(cleaned);
  if (tier1 !== undefined) return tier1;
  const firstBrace = cleaned.indexOf('{');
  if (firstBrace > 0) {
    const tier2 = tryJsonParseObject(cleaned.slice(firstBrace));
    if (tier2 !== undefined) return tier2;
  }
  if (firstBrace >= 0) {
    const region = cleaned.slice(firstBrace);
    if (region.includes(':')) {
      try {
        const tier3 = tryJsonParseObject(jsonrepair(region));
        if (tier3 !== undefined) return tier3;
      } catch {
        // Irreparable: no structured output.
      }
    }
  }
  return undefined;
}

function tryJsonParseObject(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}
