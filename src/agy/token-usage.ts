import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { TokenUsage } from '@archon/provider-contract';
import { readCapturedBytes, writePrivateFile } from '../jail/capture-fs';
import { previewText } from '../jail/failure';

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
 * The CLI wrote the database, schema included, so it is opened in a child process with a
 * time limit: a view or a computed column in it could run forever. With `captureRoot` (a
 * jailed run's database, which the CLI could have swapped for a symlink or FIFO, or
 * surrounded with planted `-wal`/`-shm` links that SQLite would open by name), the database
 * and its write-ahead log are first copied, without following symlinks, into a private
 * temporary folder, and only that copy is opened.
 */
export async function readAgyTokenTotals(
  databasePath: string,
  captureRoot?: string
): Promise<AgyTokenTotals | undefined> {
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
    return await sumTokenTotals(copy);
  } finally {
    rmSync(snapshot, { recursive: true, force: true });
  }
}

/** Longest the child may take, and the most steps and output it may produce. */
export const TOKEN_READ_TIMEOUT_MS = 5_000;
const MAX_STEPS = 100_000;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/**
 * Run by the child: prints one base64 blob per step. `gen_metadata` must be a plain table,
 * and the schema is not trusted to call functions.
 */
const READER = `
import { Database } from 'bun:sqlite';
const database = new Database(process.env.TOKEN_DATABASE, { readonly: true });
database.run('PRAGMA trusted_schema = OFF');
const found = database
  .query("SELECT type, sql FROM sqlite_schema WHERE name = 'gen_metadata' COLLATE NOCASE")
  .all();
if (found.length !== 1 || found[0].type !== 'table' || /^\\s*CREATE\\s+VIRTUAL/i.test(found[0].sql)) {
  throw new Error('gen_metadata is not a plain table');
}
let steps = 0;
let out = '';
for (const row of database.query('SELECT data FROM gen_metadata ORDER BY idx LIMIT ${MAX_STEPS + 1}').iterate()) {
  if (++steps > ${MAX_STEPS}) throw new Error('gen_metadata has too many rows');
  if (row.data instanceof Uint8Array) out += Buffer.from(row.data).toString('base64') + '\\n';
  if (out.length > ${MAX_OUTPUT_BYTES}) throw new Error('gen_metadata is too large');
}
process.stdout.write(out);
`;

/** The step blobs of a database, read by a child that is killed when it takes too long. */
function readStepBlobs(databasePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      // With BUN_BE_BUN a compiled plugin runs as the bun CLI, so `-e` works in both.
      process.execPath,
      ['-e', READER],
      {
        cwd: dirname(databasePath),
        env: { BUN_BE_BUN: '1', TOKEN_DATABASE: databasePath },
        timeout: TOKEN_READ_TIMEOUT_MS,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_OUTPUT_BYTES * 2,
      },
      (error, stdout, stderr) => {
        if (!error) resolve(stdout);
        else if (error.killed) reject(new Error('reading the token database took too long'));
        else reject(new Error(`could not read the token database: ${previewText(stderr, 500)}`));
      }
    );
  });
}

async function sumTokenTotals(databasePath: string): Promise<AgyTokenTotals> {
  const totals: AgyTokenTotals = { newInput: 0, cachedInput: 0, output: 0, steps: 0 };
  for (const line of (await readStepBlobs(databasePath)).split('\n')) {
    if (!line) continue;
    const fields = decodeStepUsage(Buffer.from(line, 'base64'));
    if (!fields) continue;
    totals.newInput += fields.get(2) ?? 0;
    totals.output += fields.get(3) ?? 0;
    totals.cachedInput += fields.get(5) ?? 0;
    totals.steps += 1;
  }
  return totals;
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
