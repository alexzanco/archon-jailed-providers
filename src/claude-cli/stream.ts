import { type Dirent, existsSync, lstatSync, opendirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { TokenUsage } from '@archon/provider-contract';
import { readCapturedText } from '../jail/capture-fs';
import { CapturedFollower, capturedSize } from '../jail/follow';
import { pluginLog } from '../jail/log';

/**
 * `claude -p --output-format stream-json` prints one JSON event per line; its transcript in
 * `~/.claude/projects/<project>/<session>.jsonl` carries the same `assistant` / `user`
 * messages. Both are read through `claudeEvents`.
 */
export type ClaudeEvent =
  | { kind: 'init'; sessionId?: string; model?: string }
  | { kind: 'text'; text: string }
  | { kind: 'call'; id: string; name: string; input?: Record<string, unknown> }
  | { kind: 'tool_result'; id: string; output: string; isError: boolean };

const TRANSCRIPT_POLL_MS = 1000;
const STDOUT_POLL_MS = 200;
const MAX_TRANSCRIPT_FILES = 1000;

export interface StreamSummary {
  sessionId?: string;
  model?: string;
  result?: Record<string, unknown>;
}

export function summarizeStream(text: string): StreamSummary {
  const summary: StreamSummary = {};
  for (const line of text.split('\n')) {
    const event = parseObject(line);
    if (!event) continue;
    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.session_id === 'string') summary.sessionId = event.session_id;
      if (typeof event.model === 'string') summary.model = event.model;
    }
    if (event.type === 'result') {
      summary.result = event;
      if (typeof event.session_id === 'string') summary.sessionId = event.session_id;
    }
  }
  return summary;
}

/** The events in one stream-json or transcript line. */
export function claudeEvents(line: string): ClaudeEvent[] {
  const event = parseObject(line);
  if (!event) return [];
  if (event.type === 'system' && event.subtype === 'init') {
    return [
      {
        kind: 'init',
        ...(typeof event.session_id === 'string' ? { sessionId: event.session_id } : {}),
        ...(typeof event.model === 'string' ? { model: event.model } : {}),
      },
    ];
  }
  const message = event.message as Record<string, unknown> | undefined;
  const content = Array.isArray(message?.content) ? (message?.content as unknown[]) : [];
  const events: ClaudeEvent[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as Record<string, unknown>;
    if (event.type === 'assistant' && item.type === 'text' && typeof item.text === 'string') {
      if (item.text.trim()) events.push({ kind: 'text', text: item.text });
    } else if (event.type === 'assistant' && item.type === 'tool_use') {
      events.push({
        kind: 'call',
        id: typeof item.id === 'string' && item.id ? item.id : 'tool',
        name: typeof item.name === 'string' ? item.name : 'tool',
        ...(item.input && typeof item.input === 'object' && !Array.isArray(item.input)
          ? { input: item.input as Record<string, unknown> }
          : {}),
      });
    } else if (event.type === 'user' && item.type === 'tool_result') {
      if (typeof item.tool_use_id !== 'string') continue;
      events.push({
        kind: 'tool_result',
        id: item.tool_use_id,
        output: resultText(item.content),
        isError: item.is_error === true,
      });
    }
  }
  return events;
}

/**
 * Follow the CLI's stdout (an unjailed run): complete lines only, until `exited` settles,
 * then once more.
 */
export async function* tailStdout(
  stdout: () => string,
  exited: Promise<unknown>
): AsyncGenerator<ClaudeEvent> {
  let offset = 0;
  let done = false;
  exited.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  for (;;) {
    const finished = done;
    const lines = completeLines(stdout(), offset, finished);
    offset = lines.offset;
    for (const line of lines.lines) yield* claudeEvents(line);
    if (finished) return;
    await sleep(STDOUT_POLL_MS);
  }
}

/** Most a poll reads, in all and from one file, and the most it reads after the CLI exited. */
const POLL_BYTES = 8 * 1024 * 1024;
const FILE_BYTES = 4 * 1024 * 1024;
const FINAL_BYTES = 64 * 1024 * 1024;

/**
 * Follow the transcripts in a jailed HOME: the supervisor captures the CLI's stdout until it
 * exits, so its transcript is the live view. A resumed session appends to its transcript, so
 * reading starts at each file's current end. The step can plant files here: a poll reads
 * the files with the least unread first, and only so much, so junk cannot stall the turn.
 * What a poll leaves out, the final stream still counts.
 */
export async function* tailTranscripts(
  captureRoot: string,
  exited: Promise<unknown>,
  initialOffsets: ReadonlyMap<string, number> = transcriptOffsets(captureRoot)
): AsyncGenerator<ClaudeEvent> {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const follower = new CapturedFollower(captureRoot, initialOffsets);
  const refused = new Set<string>();
  let done = false;
  let finalBytes = 0;
  exited.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  for (;;) {
    const finished = done;
    const files = transcriptFiles(projects)
      .map(file => ({ file, pending: follower.pending(file) }))
      .filter(entry => entry.pending > 0 || finished)
      .sort((a, b) => a.pending - b.pending);
    let budget = POLL_BYTES;
    let progressed = 0;
    for (const { file } of files) {
      let read: { lines: string[]; bytes: number };
      try {
        read = await follower.read(file, Math.min(budget, FILE_BYTES), finished);
      } catch (error) {
        if (!refused.has(file)) pluginLog().warn('claude_cli.transcript_refused', { err: error });
        refused.add(file);
        continue;
      }
      budget -= read.bytes;
      progressed += read.bytes;
      const subagent = basename(dirname(file)) === 'subagents';
      for (const line of read.lines) {
        for (const event of claudeEvents(line)) {
          // A subagent's tool calls count; its words are not the turn's.
          if (!subagent || event.kind === 'call' || event.kind === 'tool_result') yield event;
        }
      }
    }
    if (finished) {
      finalBytes += progressed;
      if (progressed === 0 || finalBytes >= FINAL_BYTES) return;
    } else await sleep(TRANSCRIPT_POLL_MS);
  }
}

/** The current end of every transcript in a jailed HOME; take it before the CLI starts. */
export function transcriptOffsets(captureRoot: string): Map<string, number> {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const offsets = new Map<string, number>();
  for (const file of transcriptFiles(projects)) {
    const size = capturedSize(file, captureRoot);
    if (size !== undefined) offsets.set(file, size);
  }
  return offsets;
}

/**
 * Every transcript below `<home>/.claude/projects/<project>/`: `<session>.jsonl`, and the
 * `<session>/subagents/*.jsonl` a subagent writes its own tool calls to.
 */
export function transcriptFiles(projects: string): string[] {
  if (!existsSync(projects)) return [];
  const files: string[] = [];
  // Real directories and regular files only: a symlink or FIFO is never listed (and reads
  // refuse them anyway).
  for (const project of directories(projects)) {
    files.push(...transcriptsIn(project));
    for (const session of directories(project)) {
      files.push(...transcriptsIn(join(session, 'subagents')));
    }
    if (files.length >= MAX_TRANSCRIPT_FILES) break;
  }
  return files.slice(0, MAX_TRANSCRIPT_FILES).sort();
}

function directories(path: string): string[] {
  return entries(path)
    .filter(entry => entry.isDirectory())
    .map(entry => join(path, entry.name));
}

function transcriptsIn(path: string): string[] {
  return entries(path)
    .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map(entry => join(path, entry.name));
}

/**
 * A directory's first entries; none when it is missing, not a directory or a symlink. The
 * count is capped: listing is synchronous and the step can create any number of files.
 */
function entries(path: string): Dirent[] {
  const found: Dirent[] = [];
  try {
    if (!lstatSync(path).isDirectory()) return found;
    const directory = opendirSync(path);
    try {
      while (found.length < MAX_TRANSCRIPT_FILES) {
        const entry = directory.readSync();
        if (!entry) break;
        found.push(entry);
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    // Unreadable: nothing to follow.
  }
  return found;
}

/** The lines after `offset` that end in a newline (all of them once `final`). */
export function completeLines(
  text: string,
  offset: number,
  final = false
): { lines: string[]; offset: number } {
  const end = final ? text.length : text.lastIndexOf('\n') + 1;
  if (end <= offset) return { lines: [], offset };
  const lines = text
    .slice(offset, end)
    .split('\n')
    .filter(line => line.trim());
  return { lines, offset: end };
}

/** Gross input (cache reads and writes included) and output, from the `result` event. */
export function tokenUsage(result: Record<string, unknown>, cost?: number): TokenUsage | undefined {
  const usage = result.usage as Record<string, unknown> | undefined;
  if (!usage) return undefined;
  const number = (value: unknown): number => (typeof value === 'number' ? value : 0);
  const cacheRead = number(usage.cache_read_input_tokens);
  const cacheWrite = number(usage.cache_creation_input_tokens);
  const input = number(usage.input_tokens) + cacheWrite + cacheRead;
  const output = number(usage.output_tokens);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output,
    ...(cost !== undefined ? { cost } : {}),
  };
}

/**
 * What the session had cost before this turn. `total_cost_usd` of a resumed session includes
 * its earlier turns; the CLI keeps the running total in the transcript's `cost-state` lines.
 */
export function sessionCostSoFar(captureRoot: string, sessionId: string): number | undefined {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const file = transcriptFiles(projects).find(path => basename(path) === `${sessionId}.jsonl`);
  let text: string | undefined;
  try {
    text = file ? readCapturedText(file, captureRoot) : undefined;
  } catch (error) {
    pluginLog().warn('claude_cli.transcript_refused', { err: error });
  }
  if (!text) return undefined;
  for (const line of text.split('\n').reverse()) {
    if (!line.includes('"cost-state"')) continue;
    const state = parseObject(line);
    if (state?.type === 'cost-state' && typeof state.totalCostUSD === 'number') {
      return state.totalCostUSD;
    }
  }
  return undefined;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(item =>
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).text === 'string'
          ? ((item as Record<string, unknown>).text as string)
          : ''
      )
      .join('\n');
  }
  return '';
}

function parseObject(line: string | undefined): Record<string, unknown> | undefined {
  if (!line?.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
