// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * game-workshop: install games approved in a Puzzle Arena Workshop registry, pinned and verified byte for byte.
 *
 *   node scripts/game-workshop.ts install <id>@<version> [--registry <spec>] [--dry-run] [--quick]
 *   node scripts/game-workshop.ts update <id> [--to <version>] [--registry <spec>] [--yes] [--force] [--quick]
 *   node scripts/game-workshop.ts verify [--online] [--strict-local]
 *   node scripts/game-workshop.ts record-local <id> <dir>                 (used by game:import)
 *   common: --lock <file> (default games.lock.json) · --games-dir <dir> (default src/games)
 *
 * <spec>: `github:<owner>/<repo>[@<ref>]` (approved.json read at <ref>, default main; files fetched from
 * raw.githubusercontent.com at the PINNED COMMIT, never a branch; PA_WORKSHOP_RAW_BASE overrides the host for
 * mirrors/tests), or a local path to a workshop checkout (files read from its working tree and accepted only if
 * they hash to the approved value). Default: --registry, else games.lock.json "registry", else $PA_WORKSHOP.
 *
 * Trust: registry/approved.json pins {commit, treeHash, per-file sha256} for each approved version (REGISTRY.md in
 * the workshop repository). Install refuses unknown and revoked versions, checks every file digest and the tree hash
 * (sha256-tree-v1, same as game-pack.ts hashFiles), runs the full validator, then records the pin in
 * games.lock.json. `verify` re-hashes installed games against the lock file (CI test: scripts/game-workshop.test.ts).
 */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');
const DEFAULT_GAMES = join(REPO, 'src/games');
const DEFAULT_LOCK = join(REPO, 'games.lock.json');
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const TREE_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_FILE = 5 * 1024 * 1024;

/** built-in games: never replaced by an install */
const BUILTIN = new Set([
  'sort', 'sliding-block', 'tetris', 'jigsaw', 'memory-match', 'merge-2048', 'lights-out', 'flow-connect', 'block-fit',
  'sokoban', 'sequence-memory', 'onet', 'word-scramble', 'word-search', 'tower-stack', 'whack-a-mole', 'ice-slide',
  'one-stroke', 'grid-memory', 'color-conflict',
]);

// ------------------------------------------------------------------ hashing (sha256-tree-v1)

export interface FileEntry {
  path: string;
  size: number;
  sha256: string;
}
export const sha256Hex = (d: Uint8Array | string) => createHash('sha256').update(d).digest('hex');
const byPath = (a: {path: string}, b: {path: string}) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** "sha256:" + sha256 over `path \0 sha256(file) \n` sorted by path. Golden vector in game-workshop.test.ts. */
export function treeHashOf(files: readonly {path: string; sha256: string}[]): string {
  return `sha256:${sha256Hex(files.slice().sort(byPath).map((f) => `${f.path}\0${f.sha256}\n`).join(''))}`;
}

export function listTree(dir: string, base = dir, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.DS_Store') continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`symlink in ${relative(base, p)}`);
    if (st.isDirectory()) listTree(p, base, out);
    else out.push(relative(base, p).split(sep).join('/'));
  }
  return out.sort();
}

export function hashDir(dir: string): {treeHash: string; files: FileEntry[]} {
  const files = listTree(dir).map((path) => {
    const data = readFileSync(join(dir, ...path.split('/')));
    return {path, size: data.length, sha256: sha256Hex(data)};
  });
  return {treeHash: treeHashOf(files), files};
}

// ------------------------------------------------------------------ registry

export interface ApprovedVersion {
  version: number;
  commit: string;
  tag?: string;
  treeHash: string;
  files: FileEntry[];
  approvedBy: string[];
  approvedAt: string;
  revoked?: {at: string; by: string; reason: string};
  license?: string;
  author?: string;
}
export interface Registry {
  schemaVersion: number;
  hashAlgorithm: string;
  games: Record<string, {versions: ApprovedVersion[]}>;
}

type Source = {kind: 'github'; owner: string; repo: string; ref: string} | {kind: 'path'; dir: string};

export function parseSpec(spec: string): Source {
  const m = /^github:([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)(?:@([A-Za-z0-9._/-]+))?$/.exec(spec);
  if (m) return {kind: 'github', owner: m[1]!, repo: m[2]!, ref: m[3] ?? 'main'};
  if (spec.startsWith('github:')) throw new Error(`bad registry spec '${spec}' (github:<owner>/<repo>[@<ref>])`);
  return {kind: 'path', dir: resolve(spec)};
}

const rawBase = () => (process.env.PA_WORKSHOP_RAW_BASE ?? 'https://raw.githubusercontent.com').replace(/\/$/, '');

async function fetchBytes(url: string): Promise<Buffer> {
  // retry transport errors (a reused keep-alive socket the server already closed → ECONNRESET); never HTTP errors
  let res: Response | undefined;
  for (let attempt = 1; !res; attempt++) {
    try {
      res = await fetch(url, {signal: AbortSignal.timeout(30_000), redirect: 'error'});
    } catch (e) {
      if (attempt >= 3 || !(e instanceof TypeError)) throw e;
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_FILE) throw new Error(`GET ${url}: ${len} bytes > ${MAX_FILE}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_FILE) throw new Error(`GET ${url}: too large`);
  return buf;
}

export async function loadRegistry(src: Source): Promise<Registry> {
  const raw =
    src.kind === 'path'
      ? readFileSync(join(src.dir, 'registry/approved.json'))
      : await fetchBytes(`${rawBase()}/${src.owner}/${src.repo}/${src.ref}/registry/approved.json`);
  const reg = JSON.parse(raw.toString('utf8')) as Registry;
  if (reg.schemaVersion !== 1 || reg.hashAlgorithm !== 'sha256-tree-v1' || typeof reg.games !== 'object') throw new Error('unsupported registry format');
  return reg;
}

const safePath = (p: string) => typeof p === 'string' && !!p && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') && !p.split('/').some((s) => s === '' || s === '.' || s === '..');

/** checks an entry is well-formed and self-consistent before trusting it */
export function checkEntry(id: string, v: ApprovedVersion): void {
  if (!SHA_RE.test(v.commit)) throw new Error(`${id}@${v.version}: commit is not a full SHA`);
  if (!TREE_RE.test(v.treeHash)) throw new Error(`${id}@${v.version}: bad treeHash`);
  if (!Array.isArray(v.files) || !v.files.length) throw new Error(`${id}@${v.version}: no files listed`);
  for (const f of v.files) if (!safePath(f.path) || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`${id}@${v.version}: unsafe file entry '${f.path}'`);
  if (treeHashOf(v.files) !== v.treeHash) throw new Error(`${id}@${v.version}: treeHash does not match its files list`);
  if (!Array.isArray(v.approvedBy) || !v.approvedBy.length) throw new Error(`${id}@${v.version}: not approved by anyone`);
}

/** fetch the approved files into `dest` and verify every digest + the tree hash. Throws on any mismatch. */
export async function fetchApproved(src: Source, id: string, v: ApprovedVersion, dest: string): Promise<void> {
  checkEntry(id, v);
  mkdirSync(dest, {recursive: true});
  for (const f of v.files) {
    const data =
      src.kind === 'path'
        ? readFileSync(join(src.dir, 'games', id, ...f.path.split('/')))
        : await fetchBytes(`${rawBase()}/${src.owner}/${src.repo}/${v.commit}/games/${id}/${f.path.split('/').map(encodeURIComponent).join('/')}`);
    if (data.length !== f.size || sha256Hex(data) !== f.sha256) {
      throw new Error(`${f.path}: content differs from the approved ${id}@${v.version}${src.kind === 'path' ? ` (check out ${v.tag ?? v.commit} in the registry checkout)` : ''}`);
    }
    const target = join(dest, ...f.path.split('/'));
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, data, {mode: 0o644});
  }
  const got = hashDir(dest).treeHash;
  if (got !== v.treeHash) throw new Error(`tree hash ${got} ≠ approved ${v.treeHash}`);
}

// ------------------------------------------------------------------ lock file

export interface LockEntry {
  id: string;
  version: number | null;
  source: 'workshop' | 'local';
  treeHash: string;
  commit: string | null;
  approvedBy: string[] | null;
  approvedAt?: string | null;
  registry?: string | null;
  installedAt: string;
}
export interface Lock {
  lockVersion: 1;
  registry?: string;
  games: Record<string, LockEntry>;
}

export function readLock(path: string): Lock {
  if (!existsSync(path)) return {lockVersion: 1, games: {}};
  const l = JSON.parse(readFileSync(path, 'utf8')) as Lock;
  if (l.lockVersion !== 1 || typeof l.games !== 'object') throw new Error(`${path}: unsupported lock format`);
  return l;
}

export function writeLock(path: string, lock: Lock): void {
  const games = Object.fromEntries(Object.keys(lock.games).sort().map((k) => [k, lock.games[k]!]));
  const out: Lock = {lockVersion: 1, ...(lock.registry ? {registry: lock.registry} : {}), games};
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
}

// ------------------------------------------------------------------ validator + ids

interface Report {
  ok: boolean;
  id: string;
  summary: Record<string, number>;
  metrics: {engineVersion?: number};
  rules: {id: string; status: string; message: string; details?: string[]}[];
}

function validate(dir: string, id: string, quick: boolean): Report {
  const args = [join(REPO, 'scripts/game-check.ts'), dir, '--json', '--no-tests', '--expect-id', id, ...(quick ? ['--quick'] : [])];
  const res = spawnSync(process.execPath, args, {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000});
  try {
    return JSON.parse(res.stdout) as Report;
  } catch {
    throw new Error(`game-check crashed (exit ${res.status}): ${(res.stderr || res.stdout).slice(-600)}`);
  }
}

function regenIds(gamesDir: string, log: (s: string) => void) {
  if (resolve(gamesDir) !== DEFAULT_GAMES) return log('game ids: not the repo games dir, id list untouched');
  const r = spawnSync(process.execPath, [join(REPO, 'scripts/gen-game-ids.ts')], {encoding: 'utf8'});
  log(r.status === 0 ? `game ids: ${r.stdout.trim()}` : `game ids: FAILED, run \`npm run game:ids\` (${r.stderr.trim()})`);
}

// ------------------------------------------------------------------ diff (for update review)

/** unified diff of two texts (LCS, 3 lines of context); big files fall back to a summary */
export function unifiedDiff(path: string, a: string, b: string): string {
  const A = a.split('\n'), B = b.split('\n');
  const n = A.length, m = B.length;
  if (n * m > 9_000_000) return `--- a/${path}\n+++ b/${path}\n@@ file too large for an inline diff: ${n} → ${m} lines @@\n`;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * w + j] = A[i] === B[j] ? L[(i + 1) * w + j + 1]! + 1 : Math.max(L[(i + 1) * w + j]!, L[i * w + j + 1]!);
  const ops: {t: ' ' | '-' | '+'; s: string; ai: number; bi: number}[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) ops.push({t: ' ', s: A[i]!, ai: i++, bi: j++});
    else if (i < n && (j === m || L[(i + 1) * w + j]! >= L[i * w + j + 1]!)) ops.push({t: '-', s: A[i]!, ai: i++, bi: j});
    else ops.push({t: '+', s: B[j]!, ai: i, bi: j++});
  }
  const out = [`--- a/${path}`, `+++ b/${path}`];
  const C = 3;
  let k = 0;
  while (k < ops.length) {
    while (k < ops.length && ops[k]!.t === ' ') k++;
    if (k >= ops.length) break;
    let start = Math.max(0, k - C), end = k;
    while (end < ops.length) {
      if (ops[end]!.t !== ' ') {
        end++;
        continue;
      }
      let run = 0;
      while (end + run < ops.length && ops[end + run]!.t === ' ') run++;
      if (end + run >= ops.length || run > 2 * C) {
        end = Math.min(ops.length, end + C);
        break;
      }
      end += run;
    }
    const hunk = ops.slice(start, end);
    const aStart = hunk[0]!.ai + 1, bStart = hunk[0]!.bi + 1;
    const aLen = hunk.filter((o) => o.t !== '+').length, bLen = hunk.filter((o) => o.t !== '-').length;
    out.push(`@@ -${aStart},${aLen} +${bStart},${bLen} @@`, ...hunk.map((o) => `${o.t}${o.s}`));
    k = end;
    start = end;
  }
  return `${out.join('\n')}\n`;
}

export function dirDiff(oldDir: string, newDir: string): {text: string; added: string[]; removed: string[]; changed: string[]} {
  const a = new Set(listTree(oldDir)), b = new Set(listTree(newDir));
  const added = [...b].filter((p) => !a.has(p)).sort(), removed = [...a].filter((p) => !b.has(p)).sort();
  const changed = [...a].filter((p) => b.has(p) && !readFileSync(join(oldDir, p)).equals(readFileSync(join(newDir, p)))).sort();
  const isText = (p: string) => /\.(ts|tsx|md|json|txt|svg)$/.test(p);
  const parts: string[] = [];
  for (const p of [...changed, ...added, ...removed].sort()) {
    if (!isText(p)) {
      parts.push(`Binary ${p}: ${added.includes(p) ? 'added' : removed.includes(p) ? 'removed' : 'changed'}\n`);
      continue;
    }
    const before = a.has(p) ? readFileSync(join(oldDir, p), 'utf8') : '';
    const after = b.has(p) ? readFileSync(join(newDir, p), 'utf8') : '';
    parts.push(unifiedDiff(p, before, after));
  }
  return {text: parts.join(''), added, removed, changed};
}

// ------------------------------------------------------------------ commands

export interface Opts {
  lock: string;
  gamesDir: string;
  registry?: string;
  log: (s: string) => void;
  quick?: boolean;
  now?: string;
}

function resolveRegistry(o: Opts, lock: Lock): string {
  const spec = o.registry ?? lock.registry ?? process.env.PA_WORKSHOP;
  if (!spec) throw new Error('no registry: pass --registry github:<owner>/<repo> (or a local workshop checkout)');
  return spec;
}

function parseIdVersion(s: string): {id: string; version: number} {
  const m = /^(.+)@(\d+)$/.exec(s);
  if (!m || !ID_RE.test(m[1]!)) throw new Error(`expected <namespace>--<game>@<version>, got '${s}'`);
  return {id: m[1]!, version: Number(m[2])};
}

export async function install(spec: string, o: Opts & {dryRun?: boolean}): Promise<LockEntry | null> {
  const {id, version} = parseIdVersion(spec);
  const lock = readLock(o.lock);
  const regSpec = resolveRegistry(o, lock);
  const src = parseSpec(regSpec);
  if (BUILTIN.has(id)) throw new Error(`'${id}' is a built-in game`);
  if (lock.games[id]) throw new Error(`${id} is already installed (v${lock.games[id]!.version}, ${lock.games[id]!.source}); use game:update`);
  if (existsSync(join(o.gamesDir, id))) throw new Error(`src/games/${id} exists but is not in games.lock.json: remove it or record it first`);
  const reg = await loadRegistry(src);
  const entry = reg.games[id]?.versions.find((v) => v.version === version);
  if (!entry) throw new Error(`${spec} is not approved in ${regSpec} (approved: ${(reg.games[id]?.versions ?? []).filter((v) => !v.revoked).map((v) => v.version).join(', ') || 'none'})`);
  if (entry.revoked) throw new Error(`${spec} was REVOKED on ${entry.revoked.at} by ${entry.revoked.by}: ${entry.revoked.reason}`);
  const tmp = mkdtempSync(join(tmpdir(), 'game-install-'));
  try {
    const stage = join(tmp, id);
    await fetchApproved(src, id, entry, stage);
    o.log(`fetched ${entry.files.length} files of ${spec} at ${entry.commit.slice(0, 12)}: every sha256 and the tree hash match (${entry.treeHash})`);
    const report = validate(stage, id, !!o.quick);
    if (!report.ok) {
      const fails = report.rules.filter((r) => r.status === 'fail');
      throw new Error(`game-check failed on the approved files (SDK/platform drift?):\n${fails.map((f) => `  FAIL ${f.id}: ${f.message}`).join('\n')}`);
    }
    if (report.metrics.engineVersion !== version) throw new Error(`engine.version ${report.metrics.engineVersion} ≠ approved version ${version}`);
    o.log(`game-check: PASS (${report.summary.pass} pass, ${report.summary.warn} warn)`);
    const rec: LockEntry = {id, version, source: 'workshop', treeHash: entry.treeHash, commit: entry.commit, approvedBy: entry.approvedBy, approvedAt: entry.approvedAt, registry: regSpec, installedAt: o.now ?? new Date().toISOString()};
    if (o.dryRun) {
      o.log(`dry run: would install into ${relative(REPO, join(o.gamesDir, id)) || join(o.gamesDir, id)}`);
      return rec;
    }
    cpSync(stage, join(o.gamesDir, id), {recursive: true});
    lock.games[id] = rec;
    lock.registry ??= regSpec;
    writeLock(o.lock, lock);
    o.log(`installed ${spec} → ${join(o.gamesDir, id)} and recorded it in ${o.lock}`);
    regenIds(o.gamesDir, o.log);
    o.log('next: review /dev/' + id + ', run `npm run ci`, commit src/games/' + id + ' + games.lock.json + src/shared/game-ids.generated.ts');
    return rec;
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
}

export async function update(id: string, o: Opts & {to?: number; yes?: boolean; force?: boolean}): Promise<'up-to-date' | 'reviewed' | 'installed'> {
  const lock = readLock(o.lock);
  const cur = lock.games[id];
  if (!cur || cur.source !== 'workshop') throw new Error(`${id} is not a workshop install in ${o.lock}`);
  const dir = join(o.gamesDir, id);
  const local = hashDir(dir).treeHash;
  if (local !== cur.treeHash && !o.force) throw new Error(`src/games/${id} was modified since install (${local} ≠ locked ${cur.treeHash}); restore it or pass --force`);
  const regSpec = o.registry ?? cur.registry ?? resolveRegistry(o, lock);
  const src = parseSpec(regSpec);
  const reg = await loadRegistry(src);
  const versions = reg.games[id]?.versions ?? [];
  const target = o.to !== undefined ? versions.find((v) => v.version === o.to) : [...versions].reverse().find((v) => !v.revoked && v.version > (cur.version ?? 0));
  if (!target) {
    if (o.to !== undefined) throw new Error(`${id}@${o.to} is not approved`);
    const revoked = versions.find((v) => v.version === cur.version)?.revoked;
    o.log(`${id} v${cur.version} is the latest approved version${revoked ? `, BUT IT WAS REVOKED: ${revoked.reason}` : ''}`);
    return 'up-to-date';
  }
  if (target.revoked) throw new Error(`${id}@${target.version} was REVOKED: ${target.revoked.reason}`);
  if (target.version <= (cur.version ?? 0)) throw new Error(`${id}@${target.version} is not newer than the installed v${cur.version}`);
  const tmp = mkdtempSync(join(tmpdir(), 'game-update-'));
  try {
    const stage = join(tmp, id);
    await fetchApproved(src, id, target, stage);
    const d = dirDiff(dir, stage);
    o.log(`${id}: v${cur.version} (${cur.commit?.slice(0, 12)}) → v${target.version} (${target.commit.slice(0, 12)}), approved by ${target.approvedBy.join(', ')} on ${target.approvedAt}`);
    o.log(`files: ${d.changed.length} changed, ${d.added.length} added, ${d.removed.length} removed`);
    o.log(d.text || '(no file changes)');
    if (!o.yes) {
      o.log(`review the diff above, then run: npm run game:update -- ${id} --to ${target.version} --yes`);
      return 'reviewed';
    }
    const report = validate(stage, id, !!o.quick);
    if (!report.ok) throw new Error(`game-check failed on ${id}@${target.version}: ${report.rules.filter((r) => r.status === 'fail').map((r) => r.id).join(', ')}`);
    rmSync(dir, {recursive: true, force: true});
    cpSync(stage, dir, {recursive: true});
    lock.games[id] = {...cur, version: target.version, treeHash: target.treeHash, commit: target.commit, approvedBy: target.approvedBy, approvedAt: target.approvedAt, registry: regSpec, installedAt: o.now ?? new Date().toISOString()};
    writeLock(o.lock, lock);
    o.log(`updated ${id} to v${target.version}`);
    return 'installed';
  } finally {
    rmSync(tmp, {recursive: true, force: true});
  }
}

export interface VerifyResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  checked: number;
}

export async function verify(o: Opts & {online?: boolean; strictLocal?: boolean}): Promise<VerifyResult> {
  const lock = readLock(o.lock);
  const errors: string[] = [], warnings: string[] = [];
  for (const [id, e] of Object.entries(lock.games)) {
    const dir = join(o.gamesDir, id);
    if (!existsSync(dir)) {
      errors.push(`${id}: in games.lock.json but src/games/${id} is missing`);
      continue;
    }
    const h = hashDir(dir).treeHash;
    if (h !== e.treeHash) {
      const msg = `${id}: content changed since ${e.source === 'workshop' ? `install of the approved v${e.version}` : 'import'} (${h} ≠ ${e.treeHash})`;
      if (e.source === 'workshop' || o.strictLocal) errors.push(msg);
      else warnings.push(`${msg}: local game, re-import or run record-local to accept`);
    }
  }
  if (existsSync(o.gamesDir)) {
    for (const name of readdirSync(o.gamesDir)) {
      const dir = join(o.gamesDir, name);
      if (name.startsWith('_') || !statSync(dir).isDirectory() || BUILTIN.has(name) || lock.games[name]) continue;
      if (existsSync(join(dir, 'game.json'))) errors.push(`${name}: has a workshop game.json but no games.lock.json entry (unknown provenance)`);
      else if (ID_RE.test(name)) warnings.push(`${name}: third-party style id without a lock entry (game:import records it)`);
    }
  }
  if (o.online) {
    const regs = new Map<string, Registry>();
    for (const [id, e] of Object.entries(lock.games)) {
      if (e.source !== 'workshop' || !e.registry) continue;
      try {
        if (!regs.has(e.registry)) regs.set(e.registry, await loadRegistry(parseSpec(e.registry)));
        const v = regs.get(e.registry)!.games[id]?.versions.find((x) => x.version === e.version);
        if (!v) errors.push(`${id}@${e.version}: no longer in ${e.registry}`);
        else if (v.revoked) errors.push(`${id}@${e.version}: REVOKED on ${v.revoked.at}: ${v.revoked.reason}`);
        else if (v.treeHash !== e.treeHash || v.commit !== e.commit) errors.push(`${id}@${e.version}: registry pin differs from the lock (commit/treeHash)`);
      } catch (err) {
        errors.push(`${id}: registry ${e.registry} unreachable (${err instanceof Error ? err.message : String(err)})`);
      }
    }
  }
  return {ok: errors.length === 0, errors, warnings, checked: Object.keys(lock.games).length};
}

/** game:import: record a locally imported game (no workshop approval) */
export function recordLocal(id: string, dir: string, o: Opts): LockEntry {
  if (!existsSync(dir)) throw new Error(`not found: ${dir}`);
  const lock = readLock(o.lock);
  if (lock.games[id]?.source === 'workshop') throw new Error(`${id} is a workshop install; refusing to overwrite its lock entry`);
  const m = /\bversion:\s*(\d+)/.exec(existsSync(join(dir, 'engine.ts')) ? readFileSync(join(dir, 'engine.ts'), 'utf8') : '');
  const rec: LockEntry = {id, version: m ? Number(m[1]) : null, source: 'local', treeHash: hashDir(dir).treeHash, commit: null, approvedBy: null, installedAt: o.now ?? new Date().toISOString()};
  lock.games[id] = rec;
  writeLock(o.lock, lock);
  return rec;
}

// ------------------------------------------------------------------ CLI

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const pos: string[] = [];
  const val = new Map<string, string>();
  const bool = new Set<string>();
  const VALUED = new Set(['--registry', '--lock', '--games-dir', '--to']);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (VALUED.has(a)) val.set(a, rest[++i] ?? '');
    else if (a.startsWith('--')) bool.add(a);
    else pos.push(a);
  }
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(process.cwd(), p));
  const o: Opts = {
    lock: val.has('--lock') ? abs(val.get('--lock')!) : DEFAULT_LOCK,
    gamesDir: val.has('--games-dir') ? abs(val.get('--games-dir')!) : DEFAULT_GAMES,
    registry: val.get('--registry'),
    quick: bool.has('--quick'),
    log: (s) => console.log(s),
  };
  switch (cmd) {
    case 'install':
      if (!pos[0]) throw new Error('usage: game:install <id>@<version> [--registry <spec>] [--dry-run]');
      await install(pos[0], {...o, dryRun: bool.has('--dry-run')});
      return 0;
    case 'update': {
      if (!pos[0]) throw new Error('usage: game:update <id> [--to <version>] [--yes] [--force]');
      const to = val.has('--to') ? Number(val.get('--to')) : undefined;
      await update(pos[0], {...o, to, yes: bool.has('--yes'), force: bool.has('--force')});
      return 0;
    }
    case 'verify': {
      const r = await verify({...o, online: bool.has('--online'), strictLocal: bool.has('--strict-local')});
      for (const w of r.warnings) console.log(`WARN ${w}`);
      for (const e of r.errors) console.error(`FAIL ${e}`);
      console.log(`game:verify: ${r.checked} locked game(s), ${r.errors.length} error(s), ${r.warnings.length} warning(s) → ${r.ok ? 'OK' : 'FAIL'}`);
      return r.ok ? 0 : 1;
    }
    case 'record-local': {
      if (!pos[0] || !pos[1]) throw new Error('usage: record-local <id> <dir>');
      const r = recordLocal(pos[0], abs(pos[1]), o);
      console.log(`recorded ${r.id} as source: local (${r.treeHash})`);
      return 0;
    }
    default:
      throw new Error('commands: install, update, verify, record-local');
  }
}

const isMain = () => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(SCRIPT);
  } catch {
    return false;
  }
};
if (isMain()) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(`REFUSED: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = 1;
    },
  );
}
