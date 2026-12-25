import { Database } from 'bun:sqlite';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProviderChunk } from '@archon/provider-contract';

/** Shared by the agy and claude-cli unit tests. */

export async function collect(generator: AsyncIterable<ProviderChunk>): Promise<ProviderChunk[]> {
  const chunks: ProviderChunk[] = [];
  for await (const chunk of generator) chunks.push(chunk);
  return chunks;
}

export function writeExecutable(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  chmodSync(path, 0o755);
  return path;
}

export type ResultChunk = Extract<ProviderChunk, { type: 'result' }>;

export function resultOf(chunks: readonly ProviderChunk[]): ResultChunk {
  const results = chunks.filter((chunk): chunk is ResultChunk => chunk.type === 'result');
  if (results.length !== 1) throw new Error(`expected one result, got ${results.length}`);
  return results[0] as ResultChunk;
}

/** The turn ended with a failed result of `failureClass`, then `settled`. */
export function expectFailure(
  chunks: readonly ProviderChunk[],
  failureClass: string
): { evidence: string; resetAt?: string } {
  const result = resultOf(chunks);
  if (result.failure?.class !== failureClass || result.isError !== true) {
    throw new Error(`expected ${failureClass}, got ${JSON.stringify(result.failure ?? result)}`);
  }
  if (chunks.at(-1)?.type !== 'settled') throw new Error('a failed turn must still settle');
  return result.failure;
}

/** A supervisor stub: skips its own arguments and execs the CLI after `--`. */
export const EXEC_SUPERVISOR =
  '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n';

/** A supervisor stub that makes `<capture-root>/author-home` the CLI's HOME. */
export const HOME_SUPERVISOR = `#!/bin/sh
capture_root=""
while [ "$1" != "--" ]; do
  if [ "$1" = "--capture-root" ]; then shift; capture_root="$1"; fi
  shift
done
shift
mkdir -p "$capture_root/author-home"
HOME="$capture_root/author-home" exec "$@"
`;

function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  for (;;) {
    const byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    bytes.push(rest ? byte | 0x80 : byte);
    if (!rest) return bytes;
  }
}

/** A length-delimited protobuf field. */
function message(field: number, body: number[]): number[] {
  return [...varint(field * 8 + 2), ...varint(body.length), ...body];
}

/** A conversation database shaped like AGY's (see agy/token-usage.ts). */
export function writeGenMetadata(
  path: string,
  steps: { newInput: number; output: number; cached: number }[]
): void {
  const database = new Database(path, { create: true });
  database.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  steps.forEach((step, index) => {
    const fields = [
      [1, 1020],
      [2, step.newInput],
      [3, step.output],
      [5, step.cached],
    ].flatMap(([field, value]) => [...varint((field ?? 0) * 8), ...varint(value ?? 0)]);
    // The usage message sits at field path 1/17/2.
    const blob = new Uint8Array(message(1, message(17, message(2, fields))));
    database.run('INSERT INTO gen_metadata VALUES (?, ?)', [index + 1, blob]);
  });
  database.close();
}
