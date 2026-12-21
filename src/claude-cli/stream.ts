import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TokenUsage } from '@archon/provider-contract';
import { readCapturedText } from '../jail/capture-fs';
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

/**
 * Follow the transcripts in a jailed HOME: the supervisor captures the CLI's stdout until it
 * exits, so its transcript is the live view. A resumed session appends to its transcript, so
 * reading starts at each file's current end.
 */
export async function* tailTranscripts(
  captureRoot: string,
  exited: Promise<unknown>,
  initialOffsets: ReadonlyMap<string, number> = transcriptOffsets(captureRoot)
): AsyncGenerator<ClaudeEvent> {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const offsets = new Map(initialOffsets);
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
    for (const file of transcriptFiles(projects)) {
      const text = readTranscript(file, captureRoot);
      if (text === undefined) continue;
      const lines = completeLines(text, offsets.get(file) ?? 0, finished);
      offsets.set(file, lines.offset);
      for (const line of lines.lines) yield* claudeEvents(line);
    }
    if (finished) return;
    await sleep(TRANSCRIPT_POLL_MS);
  }
}

/** The current end of every transcript in a jailed HOME; take it before the CLI starts. */
export function transcriptOffsets(captureRoot: string): Map<string, number> {
  const projects = join(captureRoot, 'author-home', '.claude', 'projects');
  const offsets = new Map<string, number>();
  for (const file of transcriptFiles(projects)) {
    const text = readTranscript(file, captureRoot);
    if (text !== undefined) offsets.set(file, text.length);
  }
  return offsets;
}

/**
 * A transcript in the jailed HOME, read without following symlinks or blocking on a FIFO
 * (the CLI can plant either). Undefined when it is gone or refused; a refusal is logged.
 */
function readTranscript(file: string, captureRoot: string): string | undefined {
  try {
    return readCapturedText(file, captureRoot);
  } catch (error) {
    pluginLog().warn('claude_cli.transcript_refused', { err: error });
    return undefined;
  }
}

/** Every `<session>.jsonl` below `<home>/.claude/projects/<project>/`. */
export function transcriptFiles(projects: string): string[] {
  if (!existsSync(projects)) return [];
  const files: string[] = [];
  for (const entry of readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(projects, entry.name);
    // Regular files only: a symlink or FIFO is never listed (and reads refuse them anyway).
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith('.jsonl')) files.push(join(dir, file.name));
    }
  }
  return files.sort();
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
export function tokenUsage(result: Record<string, unknown>): TokenUsage | undefined {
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
    ...(typeof result.total_cost_usd === 'number' ? { cost: result.total_cost_usd } : {}),
  };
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
