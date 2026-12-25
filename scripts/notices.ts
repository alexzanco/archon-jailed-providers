/**
 * THIRD_PARTY_NOTICES.txt: the licenses of everything a release executable contains besides
 * this repository's own code. The bundler strips license comments, so the notices have to
 * travel as a release asset of their own.
 *
 * Package texts are read from the installed packages. Bun is not an installed package, so
 * its texts are committed in `licenses/`, unchanged, from these sources:
 *
 *   bun-LICENSE.md  oven-sh/bun LICENSE.md at tag bun-v1.4.5
 *   LGPL-2.0.txt    oven-sh/WebKit Source/JavaScriptCore/COPYING.LIB at WEBKIT_COMMIT
 *   LGPL-2.1.txt    oven-sh/tinycc COPYING at TINYCC_COMMIT
 *   MIT-spdx.txt    spdx/license-list-data text/MIT.txt at 8ef412df (Bun ships no MIT text)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

/** The Bun release the texts and source locations below belong to. Keep CI on the same one. */
const BUN_VERSION = '1.4.5';
const BUN_COMMIT = 'a7733435cf40429e3b35c36072769df2052b80f1';
// From scripts/build/deps/webkit.ts and tinycc.ts of that Bun release.
const WEBKIT_COMMIT = 'd6375c72affe0f70222cdcb45012b10f0bf3a9d5';
const TINYCC_COMMIT = '05f0fafaa3be31e31d7b4b5c17dc60f62c991171';

interface Manifest {
  version?: string;
  license?: string;
  dependencies?: Record<string, string>;
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Manifest;
}

/** Every package the executables bundle: the runtime dependencies and theirs. */
function bundledPackages(root: string): string[] {
  const names = new Set(Object.keys(readManifest(root).dependencies ?? {}));
  // A Set iterates over entries added during the loop, which walks the whole tree.
  for (const name of names) {
    const manifest = readManifest(join(root, 'node_modules', name));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) names.add(dependency);
  }
  return [...names].sort();
}

function packageNotice(root: string, name: string): string {
  const dir = join(root, 'node_modules', name);
  const { version, license } = readManifest(dir);
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter(file => /^(licen[cs]e|copying|notice)/i.test(file))
        .sort()
    : [];
  if (files.length === 0) throw new Error(`No license file in the installed package ${name}`);
  const texts = files.map(file => readFileSync(join(dir, file), 'utf8').trim());
  return section(`${name} ${version ?? ''} (${license ?? 'see text'})`, texts.join('\n\n'));
}

function section(title: string, body: string): string {
  const rule = '='.repeat(78);
  return `${rule}\n${title}\n${rule}\n\n${body.trim()}\n`;
}

export function thirdPartyNotices(root: string, bunVersion: string = Bun.version): string {
  if (bunVersion !== BUN_VERSION) {
    throw new Error(
      `The notices describe Bun ${BUN_VERSION}, not ${bunVersion}. Build with ${BUN_VERSION}, ` +
        'or update scripts/notices.ts and licenses/ for the new release.'
    );
  }
  const committed = (file: string): string => readFileSync(join(root, 'licenses', file), 'utf8');
  const intro = `Third-party notices for the archon-jailed-providers executables.

Each executable is compiled with "bun build --compile". It contains this repository's code
(MIT), the packages below and the Bun ${BUN_VERSION} runtime.`;
  const bun = `Bun is MIT-licensed. It statically links JavaScriptCore and other parts of WebKit,
which are licensed under the GNU LGPL version 2, and TinyCC, under the GNU LGPL version 2.1.
Bun's own license file, reproduced below, lists every library it links and its license.

Source code of the pinned versions:

  Bun ${BUN_VERSION}  https://github.com/oven-sh/bun/tree/bun-v${BUN_VERSION} (commit ${BUN_COMMIT})
  WebKit     https://github.com/oven-sh/WebKit/tree/${WEBKIT_COMMIT}
  TinyCC     https://github.com/oven-sh/tinycc/tree/${TINYCC_COMMIT}

Relinking: the source of these executables is public and MIT-licensed, at
https://github.com/alexzanco/archon-jailed-providers. Anyone can modify Bun, JavaScriptCore
or TinyCC, build Bun as its license file describes, and rebuild the executables with that
binary ("<your bun> scripts/build.ts"; scripts/notices.ts refuses a different version
number).`;
  return [
    `${intro}\n`,
    ...bundledPackages(root).map(name => packageNotice(root, name)),
    section(`Bun ${BUN_VERSION} (MIT) and its statically linked libraries`, bun),
    section("Bun's license file (LICENSE.md)", committed('bun-LICENSE.md')),
    section('MIT License (standard text, for Bun)', committed('MIT-spdx.txt')),
    section('GNU LGPL version 2 (JavaScriptCore, WebKit)', committed('LGPL-2.0.txt')),
    section('GNU LGPL version 2.1 (TinyCC)', committed('LGPL-2.1.txt')),
  ].join('\n');
}
