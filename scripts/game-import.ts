// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * game-import: bring a validated external game module into src/games/<id> (BUILD-TIME ONLY: the game ships with
 * the next normal deploy, after an admin review and a green `npm run ci`). docs/GAME-SDK.md §1 and §11.
 *
 *   node scripts/game-import.ts <module-dir | package.zip> [--dry-run] [--quick]
 *
 * Steps:
 *  1. zip → safe extraction into a fresh temp dir (game-pack.ts --unpack: path/symlink/size/CRC checks and the
 *     manifest hash). A directory is used in place (read-only).
 *  2. full game-check (sandboxed runtime checks, module tests skipped: they would run untrusted code unsandboxed;
 *     CI runs them after the review). Any failing rule → refuse.
 *  3. refuse id collisions: an existing src/games/<id>, an id already in GAME_IDS, a built-in id.
 *  4. copy the module files into src/games/<id>/ (nothing else), regenerate the id list if the generated file exists.
 *  5. print what the admin must review.
 *
 * Exit: 0 imported (or dry run OK), 1 refused, 2 usage error.
 */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');
const GAMES = join(REPO, 'src/games');

interface Report {
  ok: boolean;
  id: string;
  summary: Record<string, number>;
  rules: {id: string; status: string; message: string; details?: string[]}[];
  metrics: {engineVersion?: number; astryxComponents?: string[]; bundle?: {viewGzBytes: number; engineGzBytes: number}; estimates?: Record<string, number>};
}

function node(args: string[], timeoutMs = 30 * 60_000) {
  return spawnSync(process.execPath, args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: timeoutMs});
}

function listFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`symlink not allowed: ${relative(base, p)}`);
    if (st.isDirectory()) listFiles(p, base, out);
    else if (name !== '.DS_Store') out.push(relative(base, p).split(sep).join('/'));
  }
  return out;
}

/** ids already known to the platform: GAME_IDS (generated file or the literal in game-contract.ts) + folders */
export function knownIds(gamesDir = GAMES): Set<string> {
  const ids = new Set<string>();
  for (const f of ['src/shared/game-ids.generated.ts', 'src/shared/game-contract.ts']) {
    const p = join(REPO, f);
    if (!existsSync(p)) continue;
    const m = /GAME_IDS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(readFileSync(p, 'utf8'));
    if (m) for (const x of m[1]!.matchAll(/'([^']+)'/g)) ids.add(x[1]!);
  }
  for (const name of readdirSync(gamesDir)) if (!name.startsWith('_') && statSync(join(gamesDir, name)).isDirectory()) ids.add(name);
  return ids;
}

export function importModule(input: string, opts: {dryRun: boolean; quick: boolean; log: (s: string) => void; gamesDir?: string; lockPath?: string}): {ok: boolean; id?: string; dest?: string} {
  const log = opts.log;
  const gamesDir = opts.gamesDir ?? GAMES;
  const isRepo = resolve(gamesDir) === GAMES;
  const lockPath = opts.lockPath ?? (isRepo ? join(REPO, 'games.lock.json') : null);
  const abs = resolve(input);
  if (!existsSync(abs)) throw new Error(`not found: ${abs}`);
  let moduleDir = abs;
  type Man = {id: string; version: number; author: string; hash: string; check?: {ok: boolean}};
  let manifest: Man | null = null;
  let tmp: string | null = null;
  try {
    if (statSync(abs).isFile()) {
      if (!abs.endsWith('.zip')) throw new Error('expected a module directory or a .zip package');
      tmp = mkdtempSync(join(tmpdir(), 'game-import-'));
      const res = node([join(REPO, 'scripts/game-pack.ts'), '--unpack', abs, join(tmp, 'pkg')]);
      if (res.status !== 0) throw new Error(`unsafe or corrupt package: ${(res.stderr || res.stdout).trim()}`);
      const out = JSON.parse(res.stdout) as {manifest: Man; moduleDir: string};
      const man = out.manifest;
      manifest = man;
      moduleDir = out.moduleDir;
      log(`package: ${man.id} v${man.version} by ${man.author} (${man.hash}, hash verified)`);
    }

    log(`running game-check${opts.quick ? ' --quick' : ''} (sandboxed runtime checks, module tests skipped)…`);
    const args = [join(REPO, 'scripts/game-check.ts'), moduleDir, '--json', '--no-tests'];
    if (opts.quick) args.push('--quick');
    if (manifest) args.push('--expect-id', manifest.id);
    const res = node(args);
    let report: Report;
    try {
      report = JSON.parse(res.stdout) as Report;
    } catch {
      throw new Error(`game-check crashed (exit ${res.status}): ${(res.stderr || res.stdout).slice(-800)}`);
    }
    const id = report.id;
    const fails = report.rules.filter((r) => r.status === 'fail');
    const warns = report.rules.filter((r) => r.status === 'warn');
    if (!report.ok) {
      log(`REFUSED: game-check failed ${fails.length} rule(s) for '${id}':`);
      for (const f of fails) {
        log(`  FAIL ${f.id}: ${f.message}`);
        for (const d of (f.details ?? []).slice(0, 5)) log(`       · ${d}`);
      }
      return {ok: false, id};
    }
    if (manifest && manifest.version !== report.metrics.engineVersion) {
      log(`REFUSED: manifest version ${manifest.version} ≠ engine.version ${report.metrics.engineVersion}`);
      return {ok: false, id};
    }

    const dest = join(gamesDir, id);
    const known = knownIds(gamesDir);
    if (existsSync(dest) || known.has(id)) {
      log(`REFUSED: id '${id}' is already used (${existsSync(dest) ? `src/games/${id} exists` : 'listed in GAME_IDS'}). A new version of an imported game is a normal code change reviewed as a diff, not an import.`);
      return {ok: false, id};
    }
    const files = listFiles(moduleDir);

    if (opts.dryRun) log(`dry run: would copy ${files.length} files to src/games/${id}/`);
    else {
      for (const f of files) cpSync(join(moduleDir, f), join(dest, f), {recursive: false});
      log(`copied ${files.length} files → src/games/${id}/`);
      if (lockPath) {
        // provenance: a local import is recorded as `source: local` (workshop installs use game:install)
        const rl = node([join(REPO, 'scripts/game-workshop.ts'), 'record-local', id, dest, '--lock', lockPath, '--games-dir', gamesDir], 60_000);
        log(rl.status === 0 ? `lock: ${rl.stdout.trim()} in ${lockPath}` : `lock: FAILED to record (${(rl.stderr || rl.stdout).trim()})`);
      }
      if (!isRepo) log('game ids: not the repo games dir, id list untouched');
      else if (existsSync(join(REPO, 'src/shared/game-ids.generated.ts'))) {
        const g = node([join(REPO, 'scripts/gen-game-ids.ts')], 60_000);
        log(g.status === 0 ? `game ids: ${g.stdout.trim()}` : `game ids: FAILED, run \`npm run game:ids\` (${g.stderr.trim()})`);
      } else {
        log(`game ids: src/shared/game-ids.generated.ts does not exist yet → add '${id}' to GAME_IDS in src/shared/game-contract.ts by hand (or land the generated-ids change first)`);
      }
    }

    // ---------------------------------------------------------------- review checklist
    const m = report.metrics;
    log('');
    log(`================ ADMIN REVIEW: ${id} ================`);
    log(`validator: PASS · ${report.summary.pass} pass · ${report.summary.warn} warn · ${report.summary.skip} skip${opts.quick ? ' (QUICK run: re-run without --quick before merging)' : ''}`);
    if (warns.length) for (const w of warns) log(`  WARN ${w.id}: ${w.message}`);
    log(`engine.version ${m.engineVersion} · client chunk ${((m.bundle?.viewGzBytes ?? 0) / 1024).toFixed(1)} KB gz · engine ${((m.bundle?.engineGzBytes ?? 0) / 1024).toFixed(1)} KB gz`);
    if (m.estimates) log(`estimated solve time: easy ${m.estimates.easy} s · expert ${m.estimates.expert} s · level 150 ${m.estimates.L150} s`);
    log(`Astryx components: ${(m.astryxComponents ?? []).join(', ') || 'none'}`);
    log('files (read every code file in full):');
    for (const f of files) {
      const buf = readFileSync(join(moduleDir, f));
      const lines = /\.(ts|tsx|md|json|svg|txt)$/.test(f) ? `${buf.toString('utf8').split('\n').length} lines` : `${buf.length} bytes`;
      log(`  ${f.padEnd(28)} ${lines.padStart(11)}  sha256:${createHash('sha256').update(buf).digest('hex').slice(0, 16)}`);
    }
    log('review:');
    log('  [ ] engine.ts: rules match DIFFICULTY.md; no obfuscated code, no hidden data, no global side effects');
    log('      (the validator is not a security boundary: read the code)');
    log('  [ ] View.tsx: no tracking, no hidden UI, copy and aria-labels in Vietnamese; Astryx-only chrome');
    log('  [ ] originality (docs/GAME-SDK.md §9): no names, art, sounds or levels of an existing branded game');
    log('  [ ] assets/: own work or a licence allowing redistribution (assets/LICENSE.md); word lists not GPL');
    log('  [ ] meta.ts: name/tagline/rules read well to a Vietnamese player; configFields help texts');
    log(`  [ ] play it: npx vite --port <port> → /dev/${id} (easy and level 150, phone ?phone=1, spectator ?ro=1, "Tự giải")`);
    log(`  [ ] npx vitest run src/games/${id}   (the module's own tests, now inside the repo)`);
    log(`  [ ] admin auto-rounds: add '${id}' to GAME_TRAITS in src/client/admin/autoRounds.ts (Record<GameId, …>),`);
    log('      unless the trait fallback has landed (see the game-sdk proposal)');
    log('  [ ] npm run ci (tsc + all tests + build), then commit src/games/<id> + games.lock.json; it ships with the next deploy');
    log('  note: this is a LOCAL import (games.lock.json source: local). Shared games go through the workshop + game:install.');
    return {ok: true, id, dest};
  } finally {
    if (tmp) rmSync(tmp, {recursive: true, force: true});
  }
}

function main() {
  const argv = process.argv.slice(2);
  const input = argv.find((a) => !a.startsWith('--'));
  const bad = argv.filter((a) => a.startsWith('--') && a !== '--dry-run' && a !== '--quick');
  if (!input || bad.length) {
    console.error('usage: node scripts/game-import.ts <module-dir | package.zip> [--dry-run] [--quick]');
    process.exit(2);
  }
  try {
    const r = importModule(input, {dryRun: argv.includes('--dry-run'), quick: argv.includes('--quick'), log: (s) => console.log(s)});
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    console.error(`REFUSED: ${e instanceof Error ? e.message : String(e)}`);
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
