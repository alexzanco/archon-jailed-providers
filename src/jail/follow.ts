import { closeSync, fstatSync, read } from 'node:fs';
import { promisify } from 'node:util';
import { openCapturedFile } from './capture-fs';

/**
 * Follow files a jailed CLI appends to. The step can plant huge (sparse) files among them,
 * so nothing here reads a file whole or blocks the event loop: each file is read from a
 * stored byte offset, asynchronously, within the caller's limit, and a line too long to be
 * a CLI's is dropped.
 */
export const MAX_LINE_BYTES = 32 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 10;

const readAt = promisify(read);

interface Position {
  offset: number;
  /** The bytes of the line still being written. */
  parts: Buffer[];
  length: number;
  /** Inside a line that was too long: ignore up to its end. */
  skipping: boolean;
}

/** A captured file's size in bytes, or undefined when it is missing or refused. */
export function capturedSize(path: string, root?: string): number | undefined {
  try {
    const fd = openCapturedFile(path, root, Number.POSITIVE_INFINITY);
    if (fd === undefined) return undefined;
    try {
      return fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export class CapturedFollower {
  private readonly positions = new Map<string, Position>();

  constructor(
    private readonly root: string | undefined,
    initialOffsets: Iterable<readonly [string, number]> = []
  ) {
    for (const [path, offset] of initialOffsets) this.positions.set(path, position(offset));
  }

  /** Bytes of `path` not read yet. */
  pending(path: string): number {
    const size = capturedSize(path, this.root);
    return size === undefined ? 0 : Math.max(0, size - (this.positions.get(path)?.offset ?? 0));
  }

  /**
   * The lines completed by the next `maxBytes` of `path`. With `final` (the writer is gone),
   * an unterminated last line counts too. Throws as {@link openCapturedFile} does.
   */
  async read(
    path: string,
    maxBytes: number,
    final = false
  ): Promise<{ lines: string[]; bytes: number }> {
    const lines: string[] = [];
    const fd = openCapturedFile(path, this.root, Number.POSITIVE_INFINITY);
    if (fd === undefined) return { lines, bytes: 0 };
    try {
      let state = this.positions.get(path);
      if (!state) {
        state = position(0);
        this.positions.set(path, state);
      }
      const size = fstatSync(fd).size;
      let bytes = 0;
      while (bytes < maxBytes && state.offset < size) {
        const length = Math.min(CHUNK_BYTES, maxBytes - bytes, size - state.offset);
        const chunk = Buffer.allocUnsafe(length);
        const { bytesRead } = await readAt(fd, chunk, 0, length, state.offset);
        if (bytesRead === 0) break;
        state.offset += bytesRead;
        bytes += bytesRead;
        split(state, chunk.subarray(0, bytesRead), lines);
      }
      if (final && state.offset >= size && state.length > 0) take(state, lines);
      return { lines, bytes };
    } finally {
      closeSync(fd);
    }
  }
}

function position(offset: number): Position {
  return { offset, parts: [], length: 0, skipping: false };
}

function split(state: Position, chunk: Buffer, lines: string[]): void {
  let start = 0;
  while (start < chunk.length) {
    const newline = chunk.indexOf(NEWLINE, start);
    const end = newline < 0 ? chunk.length : newline;
    if (!state.skipping && end > start) {
      state.parts.push(chunk.subarray(start, end));
      state.length += end - start;
      if (state.length > MAX_LINE_BYTES) {
        state.parts = [];
        state.length = 0;
        state.skipping = true;
      }
    }
    if (newline < 0) return;
    if (state.skipping) state.skipping = false;
    else take(state, lines);
    start = newline + 1;
  }
}

function take(state: Position, lines: string[]): void {
  const line = Buffer.concat(state.parts, state.length).toString('utf8');
  state.parts = [];
  state.length = 0;
  if (line.trim()) lines.push(line);
}
