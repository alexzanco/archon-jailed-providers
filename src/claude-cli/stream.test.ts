import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';

import { type ClaudeEvent, tailTranscripts, transcriptFiles, transcriptOffsets } from './stream';

const tmpRoot = mkdtempSync(join(tmpdir(), 'archon-claude-stream-'));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

const LINE = (text: string) =>
  `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}
`;

describe('transcripts in a capture root the jailed CLI wrote', () => {
  test('ignore symlinks and FIFOs and never block on them', async () => {
    const root = join(tmpRoot, 'capture');
    const project = join(root, 'author-home', '.claude', 'projects', 'p');
    mkdirSync(project, { recursive: true });
    const hostFile = join(tmpRoot, 'host.jsonl');
    writeFileSync(hostFile, LINE('host'));
    symlinkSync(hostFile, join(project, 'link.jsonl'));
    expect(spawnSync('mkfifo', [join(project, 'fifo.jsonl')]).status).toBe(0);
    // A symlinked project folder leading out of the capture root.
    symlinkSync(tmpRoot, join(root, 'author-home', '.claude', 'projects', 'escape'));
    writeFileSync(join(project, 'real.jsonl'), '');

    const projects = join(root, 'author-home', '.claude', 'projects');
    expect(transcriptFiles(projects)).toEqual([join(project, 'real.jsonl')]);
    expect(transcriptOffsets(root)).toEqual(new Map([[join(project, 'real.jsonl'), 0]]));

    writeFileSync(join(project, 'real.jsonl'), LINE('jailed'));
    const events: ClaudeEvent[] = [];
    for await (const event of tailTranscripts(root, Promise.resolve(), new Map())) {
      events.push(event);
    }
    // Only the real transcript is read; the host file behind the symlinks never is.
    expect(events).toEqual([{ kind: 'text', text: 'jailed' }]);
  }, 5_000);
});
