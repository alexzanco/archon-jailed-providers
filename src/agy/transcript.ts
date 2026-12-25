import { readCapturedHead, readCapturedText } from '../jail/capture-fs';
import { CapturedFollower } from '../jail/follow';
import { join, relative, resolve } from 'node:path';
import { userHome } from '../jail/home';

/**
 * AGY in print mode reports nothing on stdout until it exits. Its live view is the private
 * transcript it appends below its app data directory; its `--log-file` names the
 * conversation id and the app data directory. Ported from the fork's transcript-tools.ts.
 */

/** What the tailer reads, before the provider turns it into contract chunks. */
export type AgyEvent =
  | { kind: 'session'; conversationId: string }
  | { kind: 'call'; id: string; name: string; input?: Record<string, unknown> }
  | { kind: 'result'; id?: string; name: string; output: string }
  /** A file write ended: `denied` says why it was not allowed, undefined that it was done. */
  | { kind: 'write'; denied?: string };

interface AgyTranscriptStep {
  step_index?: unknown;
  type?: unknown;
  content?: unknown;
  status?: unknown;
  tool_calls?: unknown;
}

interface TranscriptLocation {
  conversationId: string;
  transcriptPath: string;
}

const CONVERSATION_ID_PATTERN =
  /(?:Print mode: conversation=|Created conversation )([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const APP_DATA_DIR_PATTERN = /CLI app data directory: (.+)$/m;
const TAIL_POLL_INTERVAL_MS = 250;
/** Most a poll reads of the transcript, and the most read after the CLI exited. */
const POLL_BYTES = 4 * 1024 * 1024;
const FINAL_BYTES = 64 * 1024 * 1024;
const LOG_HEAD_BYTES = 8 * 1024 * 1024;

function fallbackAppDataDir(): string {
  return join(userHome(), '.gemini', 'antigravity-cli');
}

/**
 * Follow the log file and the transcript until `done` settles, then read once more.
 * Yields the conversation id as soon as the log names it, then tool calls and results.
 * Transcript rows before `initialOffset` belong to earlier turns of a resumed conversation.
 * With `captureRoot`, a transcript outside it is ignored (a jailed run writes only there).
 */
export async function* tailAgyTranscript(input: {
  logFilePath: string;
  done: Promise<unknown>;
  captureRoot?: string;
  initialOffset?: number;
  toolEvents: boolean;
}): AsyncGenerator<AgyEvent> {
  const parser = new AgyTranscriptParser();
  let location: TranscriptLocation | undefined;
  let follower: CapturedFollower | undefined;
  let finalBytes = 0;
  let done = false;
  input.done.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );

  for (;;) {
    const finished = done;
    if (!location) {
      const logText = readAgyLog(input.logFilePath, input.captureRoot);
      if (logText) {
        location = resolveTranscriptLocation(logText, input.captureRoot);
        if (location) {
          follower = new CapturedFollower(input.captureRoot, [
            [location.transcriptPath, input.initialOffset ?? 0],
          ]);
          yield { kind: 'session', conversationId: location.conversationId };
        }
      }
    }
    let progressed = 0;
    if (location?.transcriptPath && follower) {
      const read = await readLines(follower, location.transcriptPath, finished);
      progressed = read.bytes;
      // Write outcomes are read even with tool events off: they decide the turn.
      for (const event of parser.parseText(read.lines.map(line => `${line}\n`).join(''))) {
        if (input.toolEvents || event.kind === 'write') yield event;
      }
    }
    if (finished) {
      finalBytes += progressed;
      if (progressed === 0 || finalBytes >= FINAL_BYTES) return;
    } else await sleep(TAIL_POLL_INTERVAL_MS);
  }
}

/** All tool events of a finished transcript (tests and offline replay). */
export async function readAgyTranscriptEvents(transcriptPath: string): Promise<AgyEvent[]> {
  const text = readTextIfExists(transcriptPath);
  if (!text) return [];
  return new AgyTranscriptParser().parseText(text.endsWith('\n') ? text : `${text}\n`);
}

/**
 * One transcript line per step. A `PLANNER_RESPONSE` step lists the tool calls it made; a
 * following upper-case step type (`RUN_COMMAND`, `VIEW_FILE`, ...) is the result of the
 * oldest call still waiting.
 */
export class AgyTranscriptParser {
  private readonly pending: { id: string; name: string }[] = [];
  private lineCarry = '';

  parseText(text: string): AgyEvent[] {
    const events: AgyEvent[] = [];
    const lines = `${this.lineCarry}${text}`.split(/\r?\n/);
    this.lineCarry = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const step = parseJsonObject(trimmed) as AgyTranscriptStep | undefined;
      if (!step) continue;
      for (const call of parseToolCalls(step)) {
        const id = `${stepIndexForId(step)}:${this.pending.length}`;
        this.pending.push({ id, name: call.name });
        events.push({
          kind: 'call',
          id,
          name: call.name,
          ...(call.input ? { input: call.input } : {}),
        });
      }
      const output = parseToolResult(step);
      if (output === undefined) continue;
      const matching = this.pending.shift();
      const name = matching?.name ?? readableToolName(step.type);
      events.push({
        kind: 'result',
        ...(matching ? { id: matching.id } : {}),
        name,
        output,
      });
      const write = writeOutcome(step, name, output);
      if (write) events.push(write);
    }
    return events;
  }
}

function resolveTranscriptLocation(
  logText: string,
  captureRoot?: string
): TranscriptLocation | undefined {
  const conversationId = agyConversationIdFromLog(logText);
  if (!conversationId) return undefined;
  const appDataDir = APP_DATA_DIR_PATTERN.exec(logText)?.[1]?.trim() || fallbackAppDataDir();
  const transcriptPath = agyTranscriptPath(appDataDir, conversationId);
  if (captureRoot && !isPathBelow(transcriptPath, captureRoot)) {
    // The id is still the conversation's; only the transcript is untrusted.
    return { conversationId, transcriptPath: '' };
  }
  return { conversationId, transcriptPath };
}

export function agyConversationIdFromLog(logText: string): string | undefined {
  return CONVERSATION_ID_PATTERN.exec(logText)?.[1];
}

/** Where AGY keeps a conversation's transcript below its app data directory. */
export function agyTranscriptPath(appDataDir: string, conversationId: string): string {
  return join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript_full.jsonl'
  );
}

/** The app data directory a log names, or AGY's default below the host HOME. */
export function agyAppDataDirFromLog(logText: string): string {
  return APP_DATA_DIR_PATTERN.exec(logText)?.[1]?.trim() || fallbackAppDataDir();
}

function isPathBelow(candidate: string, root: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !rel.includes('../');
}

/**
 * The CLI writes these files, so they are read without following symlinks or blocking on a
 * FIFO; with `captureRoot` they must also resolve inside it. Missing or refused: undefined.
 */
function readTextIfExists(path: string, captureRoot?: string): string | undefined {
  if (!path) return undefined;
  try {
    return readCapturedText(path, captureRoot);
  } catch {
    return undefined;
  }
}

/** The next lines of the transcript; missing or refused reads as nothing. */
async function readLines(
  follower: CapturedFollower,
  path: string,
  final: boolean
): Promise<{ lines: string[]; bytes: number }> {
  try {
    return await follower.read(path, POLL_BYTES, final);
  } catch {
    return { lines: [], bytes: 0 };
  }
}

/**
 * AGY's log file: the whole of it, or its first {@link LOG_HEAD_BYTES} for a jailed run,
 * whose step could grow it without bound. AGY names the conversation, the app data
 * directory and the model at the start. Throws as `openCapturedFile` does.
 */
export function readAgyLog(path: string, captureRoot?: string): string | undefined {
  try {
    return captureRoot === undefined
      ? readCapturedText(path)
      : readCapturedHead(path, captureRoot, LOG_HEAD_BYTES);
  } catch {
    return undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolveSleep => setTimeout(resolveSleep, ms));
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function parseToolCalls(
  step: AgyTranscriptStep
): { name: string; input?: Record<string, unknown> }[] {
  if (!Array.isArray(step.tool_calls)) return [];
  const calls: { name: string; input?: Record<string, unknown> }[] = [];
  for (const raw of step.tool_calls) {
    if (!raw || typeof raw !== 'object') continue;
    const call = raw as { name?: unknown; args?: unknown };
    if (typeof call.name !== 'string' || call.name.length === 0) continue;
    const input = isRecord(call.args) ? call.args : undefined;
    calls.push({ name: readableToolName(call.name), ...(input ? { input } : {}) });
  }
  return calls;
}

function parseToolResult(step: AgyTranscriptStep): string | undefined {
  if (typeof step.type !== 'string' || !isToolResultStepType(step.type)) return undefined;
  return typeof step.content === 'string' ? step.content : '';
}

/** File-writing tools, by their readable names (`write_file` is `Write File`). */
const WRITE_TOOL = /write|replace|edit/i;
const DENIED_WRITE =
  /(?:permission check failed for|user denied permission for) \w*(?:write|replace|edit)/i;

/**
 * How a file write ended. Print mode cannot ask for permission, so AGY records a refused
 * write as an error naming the permission check, or as a canceled step.
 */
function writeOutcome(
  step: AgyTranscriptStep,
  name: string,
  output: string
): { kind: 'write'; denied?: string } | undefined {
  const refused = step.status === 'ERROR' && DENIED_WRITE.test(output);
  if (!refused && !WRITE_TOOL.test(name)) return undefined;
  if (refused) {
    const line = output.split('\n').find(entry => DENIED_WRITE.test(entry));
    return { kind: 'write', denied: line?.trim() ?? name };
  }
  if (step.status === 'CANCELED') return { kind: 'write', denied: `${name} was canceled` };
  return step.status === 'DONE' ? { kind: 'write' } : undefined;
}

function isToolResultStepType(type: string): boolean {
  return (
    type === type.toUpperCase() &&
    ![
      'CHECKPOINT',
      'CONVERSATION_HISTORY',
      'EPHEMERAL_MESSAGE',
      'MODEL_RESPONSE',
      'PLANNER_RESPONSE',
      'USER_INPUT',
    ].includes(type)
  );
}

function readableToolName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0) return 'unknown';
  return name
    .split('_')
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

function stepIndexForId(step: AgyTranscriptStep): string {
  if (typeof step.step_index === 'number' || typeof step.step_index === 'string') {
    return String(step.step_index);
  }
  return 'agy-tool';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
