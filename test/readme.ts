/** Reads the parts of README.md the tests check. A `<!-- name -->` comment marks each one. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function after(marker: string): string {
  const readme = readFileSync(join(import.meta.dir, '..', 'README.md'), 'utf8');
  const at = readme.indexOf(`<!-- ${marker} -->`);
  if (at === -1) throw new Error(`README.md has no <!-- ${marker} --> marker`);
  return readme.slice(at).split('\n').slice(1).join('\n').trimStart();
}

/** The keys in the first column of the table after `<!-- keys: <name> -->`. */
export function documentedKeys(name: string): string[] {
  const rows: string[] = [];
  for (const line of after(`keys: ${name}`).split('\n')) {
    if (!line.startsWith('|')) break;
    rows.push(line);
  }
  // The header row and the separator come first.
  return rows.slice(2).map(row => /^\| `([A-Za-z_]+)` \|/.exec(row)?.[1] ?? row);
}

export interface ExampleNode {
  id: string;
  bash?: string;
  trigger_rule?: string;
  sandbox?: Record<string, unknown>;
}

/** The workflow in the YAML block after `<!-- example: jailed-workflow -->`. */
export function readmeExample(): { name: string; nodes: ExampleNode[] } {
  const block = /^```yaml\n([\s\S]*?)\n```/.exec(after('example: jailed-workflow'))?.[1];
  if (!block) throw new Error('the example marker is not followed by a yaml block');
  return Bun.YAML.parse(block) as { name: string; nodes: ExampleNode[] };
}
