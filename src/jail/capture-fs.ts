import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative } from 'node:path';

/**
 * Host-side access to files a jailed CLI could have written.
 *
 * The capture root is writable inside the jail, so anything below it may be a symlink to a
 * host file, a FIFO that blocks a reader forever, or a hard-to-read device. The plugin runs
 * outside the jail, so following any of those would read or write host files on the
 * author's behalf. Every read below a capture root goes through {@link openCapturedFile}:
 * the last path component is never followed (`O_NOFOLLOW`), the open never blocks
 * (`O_NONBLOCK`), only a regular file is accepted (checked on the open descriptor, so a
 * swap after the check does not matter), and with `root` the opened file must sit inside
 * it, which also rejects symlinked parent directories that lead elsewhere.
 */

/** Larger files are refused where the plugin reads them whole. */
export const MAX_CAPTURED_FILE_BYTES = 256 * 1024 * 1024;

const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const CREATE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const CHUNK_BYTES = 1024 * 1024;

/**
 * Open a captured file for reading. Returns undefined when it does not exist. Throws when
 * it is a symlink, not a regular file, too large, or (with `root`) outside `root`.
 * The caller closes the returned descriptor.
 */
export function openCapturedFile(
  path: string,
  root?: string,
  maxBytes = MAX_CAPTURED_FILE_BYTES
): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new Error(`refusing to read ${path}: it is a symlink`);
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(`refusing to read ${path}: not a regular file`);
    if (stats.size > maxBytes) {
      throw new Error(`refusing to read ${path}: larger than ${maxBytes} bytes`);
    }
    if (root !== undefined) assertOpenedInside(fd, path, root);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/** A captured file's bytes, or undefined when it does not exist. Throws as {@link openCapturedFile}. */
export function readCapturedBytes(path: string, root?: string): Buffer | undefined {
  const fd = openCapturedFile(path, root);
  if (fd === undefined) return undefined;
  try {
    return readAll(fd, path);
  } finally {
    closeSync(fd);
  }
}

/** A captured file's text, or undefined when it does not exist. Throws as {@link openCapturedFile}. */
export function readCapturedText(path: string, root?: string): string | undefined {
  return readCapturedBytes(path, root)?.toString('utf8');
}

/** The first `maxBytes` of a captured file as text, or undefined when it does not exist. */
export function readCapturedHead(path: string, root: string, maxBytes: number): string | undefined {
  const fd = openCapturedFile(path, root, Number.POSITIVE_INFINITY);
  if (fd === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(Math.min(fstatSync(fd).size, maxBytes));
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    return buffer.toString('utf8', 0, total);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write `data` to `path` (mode 0600) through a fresh temporary file (`O_EXCL|O_NOFOLLOW`) and
 * a rename, so whatever was at `path` before, a symlink included, is replaced, not followed.
 */
export function writePrivateFile(path: string, data: string | Uint8Array): void {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  const fd = openSync(temporary, CREATE_FLAGS, 0o600);
  try {
    try {
      const bytes = typeof data === 'string' ? Buffer.from(data) : data;
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function readAll(fd: number, path: string): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    const read = readSync(fd, chunk, 0, CHUNK_BYTES, null);
    if (read === 0) break;
    total += read;
    // The file may still be growing; never read more than the limit.
    if (total > MAX_CAPTURED_FILE_BYTES) {
      throw new Error(`refusing to read ${path}: larger than ${MAX_CAPTURED_FILE_BYTES} bytes`);
    }
    chunks.push(chunk.subarray(0, read));
  }
  return Buffer.concat(chunks, total);
}

/** The path the kernel opened must be below `root` (both fully resolved). */
function assertOpenedInside(fd: number, path: string, root: string): void {
  let opened: string;
  try {
    opened = readlinkSync(`/proc/self/fd/${fd}`);
  } catch {
    // No procfs (not Linux, where no jail runs either): resolve the path instead.
    opened = realpathSync(path);
  }
  const rel = relative(realpathSync(root), opened);
  if (rel === '' || rel === '..' || rel.startsWith('../') || rel.startsWith('/')) {
    throw new Error(`refusing to read ${path}: it resolves outside ${root}`);
  }
}
