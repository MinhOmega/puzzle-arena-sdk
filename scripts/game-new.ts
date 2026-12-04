// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * game-new: scaffold a new game module from sdk/template.
 *
 *   node scripts/game-new.ts <namespace>--<game> --name "<Tên tiếng Việt>" [--out <dir>]
 *
 * Default destination: src/games/<id>/ (so the /dev/<id> playground discovers it). Refuses to overwrite.
 * Replaces the template id and name; everything else is the example game ("Về Chỗ"), to be rewritten.
 */
import {cpSync, existsSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');
export const TEMPLATE_DIR = join(REPO, 'sdk/template');
export const TEMPLATE_ID = 'example--home-tiles';
export const TEMPLATE_NAME = 'Về Chỗ';
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function scaffold(id: string, name: string, outDir?: string): string {
  if (!ID_RE.test(id) || id.length > 40) throw new Error(`id '${id}' must be '<namespace>--<game>' kebab-case, ≤ 40 characters (e.g. acme--river-cross)`);
  const n = name.trim();
  if (!n || n.length > 24 || /['\\\n]/.test(n)) throw new Error('name: 1–24 characters, no quotes or backslashes (Vietnamese, e.g. "Qua Sông")');
  const dest = resolve(outDir ?? join(REPO, 'src/games', id));
  if (existsSync(dest)) throw new Error(`${dest} already exists`);
  cpSync(TEMPLATE_DIR, dest, {recursive: true});
  const patch = (file: string, pairs: [string, string][]) => {
    const p = join(dest, file);
    let src = readFileSync(p, 'utf8');
    for (const [from, to] of pairs) {
      if (!src.includes(from)) throw new Error(`template changed: '${from}' not found in ${file}`);
      src = src.split(from).join(to);
    }
    writeFileSync(p, src);
  };
  // in the open-source SDK the template files carry Apache-2.0 SPDX headers: they stay (the licence requires the
  // notices to be kept); the author adds their own copyright line and declares the game's licence in game.json
  patch('engine.ts', [[`'${TEMPLATE_ID}'`, `'${id}'`]]);
  patch('meta.ts', [[`'${TEMPLATE_ID}'`, `'${id}'`], [`name: '${TEMPLATE_NAME}'`, `name: '${n}'`]]);
  patch('engine.test.ts', [[`describe('${TEMPLATE_ID}'`, `describe('${id}'`]]);
  return dest;
}

function main() {
  const argv = process.argv.slice(2);
  let id = '', name = '', out: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--name') name = argv[++i] ?? '';
    else if (a === '--out') out = argv[++i];
    else if (!a.startsWith('--')) id = a;
  }
  try {
    if (!id || !name) throw new Error('usage: node scripts/game-new.ts <namespace>--<game> --name "<Tên tiếng Việt>" [--out <dir>]');
    const dest = scaffold(id, name, out);
    console.log(`scaffolded ${id} → ${dest}`);
    console.log('next:');
    console.log('  1. npm run game:ids   (adds the id to GameId; until it exists, add the id to GAME_IDS in your own checkout)');
    console.log('  2. rewrite DIFFICULTY.md, engine.ts, engine.test.ts, meta.ts, View.tsx (docs/GAME-SDK.md)');
    console.log(`  3. npx vite --port 5199  →  http://localhost:5199/dev/${id}`);
    console.log(`  4. npm run game:check -- ${out ?? `src/games/${id}`}`);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

// compare real paths: /tmp → /private/tmp (macOS) or a symlinked checkout must still run main()
const isMain = () => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SCRIPT);
  } catch {
    return false;
  }
};
if (isMain()) main();
