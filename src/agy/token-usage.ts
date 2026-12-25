import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { TokenUsage } from '@archon/provider-contract';
import { readCapturedBytes, writePrivateFile } from '../jail/capture-fs';

/**
 * AGY does not print token usage. It records one protobuf message per model
 * step in its per-conversation SQLite database,
 * `<app data dir>/conversations/<conversationId>.db`, table `gen_metadata`.
 * The usage of a step is the message at field path 1/17/2 of its blob, with the
 * varint fields 1 = model id, 2 = new input tokens, 3 = output tokens,
 * 5 = cached input tokens. The path is walked field by field: a byte scan reads
 * the wrong bytes once a length needs more than one byte.
 */

export interface AgyTokenTotals {
  newInput: number;
  cachedInput: number;
  output: number;
  steps: number;
}

export function agyConversationDatabasePath(appDataDir: string, conversationId: string): string {
  return join(appDataDir, 'conversations', `${conversationId}.db`);
}

/** AGY's app data directory inside the jailed HOME (`author-home/`) of a capture root. */
export function jailedAppDataDir(captureRoot: string): string {
  return join(captureRoot, 'author-home', '.gemini', 'antigravity-cli');
}

/**
 * Sum the token counts of every recorded step. Undefined when there is no database.
 *
 * With `captureRoot` (a jailed run's database, which the CLI could have swapped for a
 * symlink or FIFO, or surrounded with planted `-wal`/`-shm` links that SQLite would open by
 * name), the database and its write-ahead log are first copied, without following symlinks,
 * into a private temporary folder, and only that copy is opened.
 */
export function readAgyTokenTotals(
  databasePath: string,
  captureRoot?: string
): AgyTokenTotals | undefined {
  if (captureRoot === undefined) {
    return existsSync(databasePath) ? sumTokenTotals(databasePath) : undefined;
  }
  const database = readCapturedBytes(databasePath, captureRoot);
  if (database === undefined) return undefined;
  const snapshot = mkdtempSync(join(tmpdir(), 'archon-agy-tokens-'));
  try {
    const copy = join(snapshot, 'conversation.db');
    writePrivateFile(copy, database);
    const wal = readCapturedBytes(`${databasePath}-wal`, captureRoot);
    if (wal !== undefined) writePrivateFile(`${copy}-wal`, wal);
    return sumTokenTotals(copy);
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

function sumTokenTotals(databasePath: string): AgyTokenTotals {
  const database = new Database(databasePath, { readonly: true });
  try {
    const rows = database
      .query<{ data: unknown }, []>('SELECT data FROM gen_metadata ORDER BY idx')
      .all();
    const totals: AgyTokenTotals = { newInput: 0, cachedInput: 0, output: 0, steps: 0 };
    for (const row of rows) {
      if (!(row.data instanceof Uint8Array)) continue;
      const fields = decodeStepUsage(row.data);
      if (!fields) continue;
      totals.newInput += fields.get(2) ?? 0;
      totals.output += fields.get(3) ?? 0;
      totals.cachedInput += fields.get(5) ?? 0;
      totals.steps += 1;
    }
    return totals;
  } finally {
    database.close();
  }
}

/**
 * Token usage of one turn: the conversation totals after the turn minus the
 * totals before it (a resumed conversation's database already holds earlier
 * turns). Input includes cached input, as for the Claude providers.
 */
export function agyTurnTokenUsage(
  after: AgyTokenTotals,
  before: AgyTokenTotals | undefined
): TokenUsage {
  const newInput = after.newInput - (before?.newInput ?? 0);
  const cachedInput = after.cachedInput - (before?.cachedInput ?? 0);
  const output = after.output - (before?.output ?? 0);
  const input = newInput + cachedInput;
  return { input, output, total: input + output };
}

const USAGE_PATH = [1, 17, 2];

/**
 * The token counts of one step. Undefined, never a throw, when the blob is malformed or
 * truncated, has no message at {@link USAGE_PATH}, or that message has no token count.
 * Protobuf leaves zero values out, so a missing count among the others is zero.
 */
function decodeStepUsage(blob: Uint8Array): Map<number, number> | undefined {
  let message = readMessage(blob);
  for (const field of USAGE_PATH) {
    const nested = message?.find(
      entry => entry.field === field && entry.value instanceof Uint8Array
    )?.value;
    message = nested instanceof Uint8Array ? readMessage(nested) : undefined;
  }
  if (!message) return undefined;
  const counts = new Map<number, number>();
  for (const { field, value } of message) {
    if (typeof value === 'number') counts.set(field, value);
  }
  return [2, 3, 5].some(field => counts.has(field)) ? counts : undefined;
}

interface ProtoField {
  field: number;
  /** A number for a varint, the bytes for a length-delimited field, else undefined. */
  value: number | Uint8Array | undefined;
}

/** The fields of one protobuf message, or undefined if it does not parse to its last byte. */
function readMessage(data: Uint8Array): ProtoField[] | undefined {
  const fields: ProtoField[] = [];
  let index = 0;
  while (index < data.length) {
    const key = readVarint(data, index);
    if (!key) return undefined;
    const field = Math.floor(key.value / 8);
    const wireType = key.value % 8;
    index = key.next;
    let value: number | Uint8Array | undefined;
    if (wireType === 0) {
      const varint = readVarint(data, index);
      if (!varint) return undefined;
      value = varint.value;
      index = varint.next;
    } else if (wireType === 2) {
      const length = readVarint(data, index);
      if (!length) return undefined;
      index = length.next + length.value;
      value = data.subarray(length.next, index);
    } else if (wireType === 1) {
      index += 8;
    } else if (wireType === 5) {
      index += 4;
    } else {
      return undefined;
    }
    if (field === 0 || index > data.length) return undefined;
    fields.push({ field, value });
  }
  return fields;
}

function readVarint(data: Uint8Array, start: number): { value: number; next: number } | undefined {
  let value = 0;
  let multiplier = 1;
  // A 64-bit varint is at most ten bytes.
  for (let index = start; index < data.length && index < start + 10; index += 1) {
    const byte = data[index] ?? 0;
    value += (byte & 0x7f) * multiplier;
    multiplier *= 128;
    if ((byte & 0x80) === 0) return { value, next: index + 1 };
  }
  return undefined;
}
