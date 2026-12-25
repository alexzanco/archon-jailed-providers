import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import { agyConversationDatabasePath, agyTurnTokenUsage, readAgyTokenTotals } from './token-usage';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-agy-tokens-'));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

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

function usageBytes(fields: [number, number][]): number[] {
  return fields.flatMap(([field, value]) => [...varint(field * 8), ...varint(value)]);
}

/** A gen_metadata blob as AGY nests it: the usage message sits at field path 1/17/2. */
function blob(usage: number[]): Uint8Array {
  return new Uint8Array(message(1, [...varint(3 * 8), 1, ...message(17, message(2, usage))]));
}

function step(fields: [number, number][]): Uint8Array {
  return blob(usageBytes(fields));
}

function writeDatabase(name: string, blobs: (Uint8Array | string)[]): string {
  const path = join(tmpRoot, name);
  const database = new Database(path, { create: true });
  database.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
  blobs.forEach((blob, index) => {
    database.run('INSERT INTO gen_metadata VALUES (?, ?)', [index, blob]);
  });
  database.close();
  return path;
}

describe('readAgyTokenTotals', () => {
  test('sums new, cached and output tokens across steps', async () => {
    const path = writeDatabase('sum.db', [
      step([
        [1, 1525],
        [2, 12981],
        [3, 423],
        [6, 24],
      ]),
      step([
        [1, 1525],
        [2, 4789],
        [3, 120],
        [5, 282988],
      ]),
    ]);
    expect(await readAgyTokenTotals(path)).toEqual({
      newInput: 17770,
      cachedInput: 282988,
      output: 543,
      steps: 2,
    });
  });

  test('reads a usage message of 128 bytes or more (two-byte length)', async () => {
    const usage = [
      ...usageBytes([
        [1, 1525],
        [2, 12981],
        [3, 423],
        [5, 77],
      ]),
      ...message(9, new Array<number>(150).fill(0x61)),
    ];
    expect(usage.length).toBeGreaterThanOrEqual(128);
    const path = writeDatabase('long.db', [blob(usage)]);
    expect(await readAgyTokenTotals(path)).toEqual({
      newInput: 12981,
      cachedInput: 77,
      output: 423,
      steps: 1,
    });
  });

  test('counts a step whose zero counts protobuf left out', async () => {
    const path = writeDatabase('zero.db', [
      step([
        [1, 1],
        [2, 5],
      ]),
    ]);
    expect(await readAgyTokenTotals(path)).toEqual({
      newInput: 5,
      cachedInput: 0,
      output: 0,
      steps: 1,
    });
  });

  test('skips malformed, truncated and unrelated rows without throwing', async () => {
    const whole = step([
      [2, 5],
      [3, 6],
    ]);
    const path = writeDatabase('skip.db', [
      'not a blob',
      new Uint8Array([]),
      new Uint8Array([1, 2, 3]),
      // no token counts
      step([[1, 1525]]),
      // the usage shape outside path 1/17/2
      new Uint8Array(
        message(
          2,
          usageBytes([
            [1, 1],
            [2, 5],
            [3, 6],
          ])
        )
      ),
      // cut off at every length
      ...Array.from({ length: whole.length - 1 }, (_, index) => whole.slice(0, index + 1)),
      // truncated varint inside the usage message
      blob([0x10, 0xff]),
      // fixed64 running past the end, a group wire type, field number zero
      blob([0x10, 0x05, 0x49, 0x01]),
      blob([0x10, 0x05, 0x4b]),
      blob([0x10, 0x05, 0x00, 0x01]),
    ]);
    expect(await readAgyTokenTotals(path)).toEqual({
      newInput: 0,
      cachedInput: 0,
      output: 0,
      steps: 0,
    });
  });

  test.each([
    ['a view', "CREATE VIEW gen_metadata AS SELECT 1 AS idx, x'00' AS data"],
    ['a virtual table', 'CREATE VIRTUAL TABLE gen_metadata USING fts5(data, idx)'],
  ])('refuses %s in place of the table', async (_, schema) => {
    const path = join(tmpRoot, `schema-${_.replaceAll(' ', '-')}.db`);
    const database = new Database(path, { create: true });
    database.run(schema);
    database.close();
    await expect(readAgyTokenTotals(path)).rejects.toThrow(/not a plain table/);
  });

  test('refuses a table with more rows than a conversation has', async () => {
    const path = writeDatabase('rows.db', []);
    const database = new Database(path);
    database.run(
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c LIMIT 100001) ' +
        "INSERT INTO gen_metadata SELECT x, x'00' FROM c"
    );
    database.close();
    await expect(readAgyTokenTotals(path)).rejects.toThrow(/too many rows/);
  });

  test('returns undefined when the conversation has no database', async () => {
    expect(await readAgyTokenTotals(join(tmpRoot, 'missing.db'))).toBeUndefined();
  });

  test('locates the conversation database below the app data directory', async () => {
    expect(agyConversationDatabasePath('/h/.gemini/antigravity-cli', 'abc')).toBe(
      '/h/.gemini/antigravity-cli/conversations/abc.db'
    );
  });
});

describe('agyTurnTokenUsage', () => {
  test('reports the whole conversation for a first turn', async () => {
    expect(
      agyTurnTokenUsage({ newInput: 30, cachedInput: 18, output: 8, steps: 2 }, undefined)
    ).toEqual({ input: 48, output: 8, total: 56 });
  });

  test('reports only the new steps of a resumed turn', async () => {
    expect(
      agyTurnTokenUsage(
        { newInput: 34, cachedInput: 118, output: 10, steps: 3 },
        { newInput: 30, cachedInput: 18, output: 8, steps: 2 }
      )
    ).toEqual({ input: 104, output: 2, total: 106 });
  });
});

describe('readAgyTokenTotals on a jailed capture root', () => {
  const usage = step([
    [1, 7],
    [2, 100],
    [3, 20],
    [5, 30],
  ]);

  test('reads a snapshot that includes the uncheckpointed write-ahead log', async () => {
    const root = join(tmpRoot, 'capture-wal');
    mkdirSync(root);
    const path = join(root, 'conversation.db');
    const writer = new Database(path, { create: true });
    writer.run('PRAGMA journal_mode = WAL');
    writer.run('PRAGMA wal_autocheckpoint = 0');
    writer.run('CREATE TABLE gen_metadata (idx INTEGER, data BLOB)');
    writer.run('INSERT INTO gen_metadata VALUES (?, ?)', [0, usage]);
    // Still open: the rows live only in conversation.db-wal.
    expect(await readAgyTokenTotals(path, root)).toEqual({
      newInput: 100,
      cachedInput: 30,
      output: 20,
      steps: 1,
    });
    writer.close();
  });

  test('refuses a database symlinked out of the capture root, or a FIFO', async () => {
    const root = join(tmpRoot, 'capture-hostile');
    mkdirSync(root);
    const hostDatabase = writeDatabase('host.db', [usage]);
    symlinkSync(hostDatabase, join(root, 'link.db'));
    await expect(readAgyTokenTotals(join(root, 'link.db'), root)).rejects.toThrow(/symlink/);
    expect(spawnSync('mkfifo', [join(root, 'fifo.db')]).status).toBe(0);
    await expect(readAgyTokenTotals(join(root, 'fifo.db'), root)).rejects.toThrow(
      /not a regular file/
    );
    expect(await readAgyTokenTotals(join(root, 'missing.db'), root)).toBeUndefined();
  });
});
