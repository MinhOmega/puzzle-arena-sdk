// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * game-check: validator for Puzzle Arena game modules (docs/GAME-SDK.md §9).
 *
 *   node scripts/game-check.ts <module-dir> [options]          (npm run game:check -- <module-dir>)
 *
 * Options:
 *   --json            print the machine-readable report only (stdout)
 *   --strict          strict perf budgets (also PERF=1); default asserts 3× the budget, like the repo tests
 *   --quick           fewer seeds / configs (fast feedback while designing; import uses the full run)
 *   --seeds N         seeds per preset (default 5, quick 2)
 *   --no-typecheck    skip tsc        --no-bundle   skip bundle size     --no-runtime   skip every engine run
 *   --no-tests        skip the module's own engine.test.ts (vitest)
 *   --no-sandbox      run the engine in this process (debugging only)
 *   --timeout-sec N   kill the runtime checks after N s (default 900)
 *
 * Exit code: 0 = no rule failed, 1 = at least one rule failed, 2 = usage error / crash.
 *
 * How it works (no runtime loading of third-party code into the platform, see docs/GAME-SDK.md §1):
 *  1. A MIRROR of the repo layout is built in a temp dir: <tmp>/src/games/<id> (copy of the module),
 *     <tmp>/src/shared (copy, GAME_IDS extended with <id>), <tmp>/src/games/_kit and <tmp>/node_modules (symlinks).
 *     A module is written as if it lived in src/games/<id>, which is where `game:import` puts it.
 *  2. Static rules on the AST (vite's oxc parser): engine purity + import allowlist, View design-language rules.
 *  3. `tsc` on the mirror (TypeScript errors in the module files only).
 *  4. vite builds: an SSR bundle of engine + meta for the runtime checks, and minified client bundles for size.
 *  5. Runtime checks run in a CHILD process with Node's permission model (read-only access to the mirror, no
 *     writes, no child processes/workers, no eval, empty env) and a timeout. This contains accidents (infinite
 *     loops, stray file access). It is a quality gate, NOT a security boundary: admins still review the source.
 *  6. Optional: the module's own engine.test.ts with vitest on the mirror (NOT sandboxed: run it only on code you
 *     trust; game:import skips it, CI runs it after the admin review).
 */
import {spawn, spawnSync} from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, extname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {gzipSync} from 'node:zlib';

// ================================================================== constants

export const VALIDATOR_VERSION = 2;
/** SDK contract version a module targets (game.json `sdkVersion`); bump on breaking contract changes */
export const SDK_VERSION = 1;
const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');

/**
 * Budgets. Perf numbers follow docs/DIFFICULTY.md §5; wall-clock asserts use 3× the budget unless --strict/PERF=1.
 *  - viewChunkGzKB: the module's own client code (engine + meta + View, minified + gzip), shared deps excluded
 *    (react, Astryx, zod, src/shared, _kit). docs/GAME-SDK.md §6 sets ≤ 25 KB (the platform's hard cap is 60 KB gz), which keeps
 *    room for the Astryx components a game pulls in and for phones on 3G. The 20 built-in games measure
 *    ~4–19 KB with this method (see the smoke report).
 *  - engineGzKB: engine alone, minified + gzip: it ships in the Worker bundle (shared 3 MB/10 MB limit) for
 *    every game.
 */
export const BUDGETS = {
  generateP95Ms: 50,
  generateMaxMs: 200,
  secretGenerateMs: 5,
  solveMs: 2000,
  applyMeanUs: 100,
  viewChunkGzKB: 25,
  engineGzKB: 40,
  scoreTolerance: 15,
  easySec: [30, 60] as const,
  expertSec: [180, 300] as const,
  rulesCount: [3, 6] as const,
  secretViewKB: 64,
  assetFileKB: 256,
  assetsTotalKB: 1024,
} as const;
const LOOSE_FACTOR = 3;

/** ids of the games that predate the SDK: the namespace rule is waived for them */
export const LEGACY_IDS = [
  'sort', 'sliding-block', 'tetris', 'jigsaw', 'memory-match', 'merge-2048', 'lights-out', 'flow-connect', 'block-fit',
  'sokoban', 'sequence-memory', 'onet', 'word-scramble', 'word-search', 'tower-stack', 'whack-a-mole', 'ice-slide',
  'one-stroke', 'grid-memory', 'color-conflict',
];

/** `<namespace>--<game>`, both kebab-case, e.g. `acme--river-cross` */
export const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
export const ID_MAX = 40;

export const REQUIRED_FILES = ['engine.ts', 'meta.ts', 'View.tsx', 'index.ts', 'DIFFICULTY.md', 'engine.test.ts'];
/** optional: workshop metadata (required by the workshop, installed with the game) */
export const OPTIONAL_FILES = ['game.json'];
/** src/shared files that make up the public game contract (mirrored for checks; exported by scripts/sdk-export.ts) */
export const SDK_SHARED_FILES = ['game-contract.ts', 'rng.ts', 'difficulty.ts', 'game-ids.generated.ts'];

/**
 * OSI-approved SPDX ids accepted in game.json (https://opensource.org/licenses). Copyleft ones are accepted with a
 * warning: a deployment that serves the game must meet their source-sharing terms.
 */
export const OSI_LICENSES = new Set([
  '0BSD', 'AFL-3.0', 'AGPL-3.0-only', 'AGPL-3.0-or-later', 'Apache-2.0', 'Artistic-2.0', 'BlueOak-1.0.0', 'BSD-1-Clause',
  'BSD-2-Clause', 'BSD-2-Clause-Patent', 'BSD-3-Clause', 'BSL-1.0', 'CDDL-1.0', 'CECILL-2.1', 'ECL-2.0', 'EPL-1.0',
  'EPL-2.0', 'EUPL-1.2', 'GPL-2.0-only', 'GPL-2.0-or-later', 'GPL-3.0-only', 'GPL-3.0-or-later', 'ISC',
  'LGPL-2.1-only', 'LGPL-2.1-or-later', 'LGPL-3.0-only', 'LGPL-3.0-or-later', 'MIT', 'MIT-0', 'MPL-2.0', 'MS-PL',
  'MulanPSL-2.0', 'NCSA', 'OSL-3.0', 'PostgreSQL', 'UPL-1.0', 'Unlicense', 'Zlib',
]);
const COPYLEFT_RE = /^(AGPL|GPL|LGPL|MPL|EPL|EUPL|CDDL|OSL|CECILL|MS-RL)/;
const GITHUB_HANDLE_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

/** game.json (workshop metadata). Returns failures and notes. */
export function checkGameJson(dir: string, id: string, files: Set<string>): {bad: string[]; notes: string[]} {
  const bad: string[] = [];
  const notes: string[] = [];
  let g: Record<string, unknown>;
  try {
    g = JSON.parse(readFileSync(join(dir, 'game.json'), 'utf8')) as Record<string, unknown>;
  } catch (e) {
    return {bad: [`game.json is not valid JSON (${errMsg(e)})`], notes};
  }
  const str = (k: string, max: number) => {
    const v = g[k];
    if (typeof v !== 'string' || !v.trim()) bad.push(`game.json: '${k}' is required (string)`);
    else if (v.length > max) bad.push(`game.json: '${k}' is longer than ${max} characters`);
    return typeof v === 'string' ? v : '';
  };
  if (g.id !== id) bad.push(`game.json: id '${String(g.id)}' ≠ module id '${id}'`);
  str('name', 24);
  str('description', 280);
  str('author', 80);
  const gh = str('github', 39);
  if (gh && !GITHUB_HANDLE_RE.test(gh)) bad.push(`game.json: github '${gh}' is not a GitHub handle (no @, no URL)`);
  const lic = str('license', 40);
  if (lic && !OSI_LICENSES.has(lic)) bad.push(`game.json: license '${lic}' is not an OSI-approved SPDX id (e.g. MIT, Apache-2.0, BSD-3-Clause)`);
  else if (lic && COPYLEFT_RE.test(lic)) notes.push(`license ${lic} is copyleft: deployments that serve this game must meet its source-sharing terms`);
  if (g.sdkVersion !== SDK_VERSION) bad.push(`game.json: sdkVersion must be ${SDK_VERSION} (got ${String(g.sdkVersion)})`);
  const shots = g.screenshots;
  if (!Array.isArray(shots) || shots.length === 0) bad.push("game.json: 'screenshots' needs 1–6 images under assets/ (phone portrait first)");
  else {
    if (shots.length > 6) bad.push('game.json: at most 6 screenshots');
    for (const s of shots) {
      if (typeof s !== 'string' || !/^assets\/[\w./-]+\.(png|webp|jpg|jpeg)$/i.test(s) || s.includes('..')) bad.push(`game.json: screenshot '${String(s)}' must be assets/<name>.png|webp|jpg`);
      else if (!files.has(s)) bad.push(`game.json: screenshot '${s}' does not exist`);
    }
  }
  const known = new Set(['id', 'name', 'description', 'author', 'github', 'license', 'screenshots', 'sdkVersion', 'homepage', 'tags']);
  for (const k of Object.keys(g)) if (!known.has(k)) notes.push(`game.json: unknown field '${k}'`);
  if (g.homepage !== undefined && (typeof g.homepage !== 'string' || !/^https:\/\//.test(g.homepage))) bad.push("game.json: 'homepage' must be an https URL");
  return {bad, notes};
}
const ASSET_EXT = new Set(['.svg', '.png', '.webp', '.jpg', '.jpeg', '.json', '.txt', '.md']);

export const DIAL_SCORE_LEVELS = [1, 15, 40, 65, 90, 120, 150];
export const DIAL_SOLVE_LEVELS = [1, 25, 50, 75, 100, 125, 150];
const PRESET_LEVEL_FALLBACK = {easy: 15, medium: 40, hard: 65, expert: 90};

/** rule catalogue: id → what it checks (docs/GAME-SDK.md §9 lists the same ids) */
export const RULES: Record<string, string> = {
  'structure.files': 'required files present, nothing outside the allowed file set',
  'structure.id': 'id is namespaced kebab-case (<namespace>--<game>) and matches the folder',
  'structure.index': 'index.ts default-exports {engine, meta, View} from ./engine, ./meta, ./View',
  'structure.assets': 'assets/ holds only small static files',
  'structure.game-json': 'game.json (workshop metadata), when present: id, name, author, GitHub handle, OSI licence, screenshots, sdkVersion',
  'typecheck': 'tsc passes on the module files',
  'engine.purity': 'engine/meta code is pure: no Math.random, Date, performance, DOM, globalThis, network, timers, eval',
  'engine.imports': 'engine/meta imports only zod, src/shared contract/rng/difficulty, _kit engine helpers',
  'view.imports': 'View imports only react, Astryx deep paths, src/shared contract/rng/difficulty, _kit, the module itself',
  'view.board-frame': 'board rendered inside _kit/BoardFrame',
  'view.elements': 'no raw HTML elements: chrome = Astryx components, board = SVG (or canvas)',
  'view.tokens': 'no raw hex/rgb/hsl colours, no px literals, no named colours: tokens only',
  'view.token-names': 'every var(--…) used exists in Astryx (or is a --pa-* platform variable)',
  'view.no-global-css': 'no CSS file imports or injected global stylesheets',
  'view.no-network': 'no fetch/WebSocket/XHR/beacon/dynamic import/external URLs',
  'view.no-storage': 'no localStorage/sessionStorage/indexedDB/cookies',
  'view.motion': 'motion uses transform/opacity, duration/ease tokens, and respects prefers-reduced-motion',
  'view.pointer': 'pointer events or onClick (no mouse-only / touch-only handlers)',
  'view.read-only': 'View honours readOnly (spectator mode)',
  'view.keyboard': 'keyboard support (onKeyDown / tabIndex)',
  'contract.exports': 'engine implements the full SDK contract (incl. solve, fromLevel, estimateSolveSec, analyze)',
  'contract.presets': 'configSchema accepts the four presets',
  'meta.id': 'meta.id === engine.id === module id',
  'meta.copy': 'Vietnamese name, tagline, rules and labels',
  'meta.rules': 'rules has 3–6 non-empty items',
  'meta.config-fields': 'configFields keys/kinds/bounds match configSchema',
  'behaviour.determinism': 'same seed → same puzzle, same init, same replay',
  'behaviour.json': 'config, puzzle, states and moves are JSON-serialisable',
  'behaviour.solve': 'solve() returns schema-valid moves that replay to done, every preset × seeds',
  'behaviour.no-mutation': 'apply/status/init/solve/analyze never mutate their inputs',
  'behaviour.illegal-moves': 'apply() never throws on schema-valid moves; returns null or a valid state',
  'behaviour.random-configs': 'random in-bounds configs generate solvable puzzles',
  'behaviour.secret': 'secret mode: JSON-safe, small public views',
  'dial.schema': 'fromLevel(1..150) passes configSchema and is deterministic',
  'dial.anchors': 'fromLevel(PRESET_LEVEL[d]) ≈ presets[d]',
  'dial.monotone': 'estimateSolveSec and analyze().score never decrease along the dial',
  'dial.calibration': 'easy 30–60 s, expert 180–300 s, level 150 not capped',
  'dial.score': 'analyze(generate(fromLevel(L))).score within ±15 of L',
  'dial.solvable': 'solve() replays to done along the dial',
  'perf.generate': 'generate + analyze p95 < 50 ms (worst < 200 ms)',
  'perf.secret': 'secret-mode generate < 5 ms',
  'perf.solve': 'solve() < 2 s',
  'perf.apply': 'apply() mean < 100 µs over a long move log',
  'bundle.view': 'client chunk (engine + meta + View) ≤ 25 KB gz',
  'bundle.engine': 'engine ≤ 40 KB gz (Worker bundle)',
  'tests.module': "the module's engine.test.ts passes",
  'runtime': 'runtime checks ran to completion',
};

// ================================================================== report model

export type Status = 'pass' | 'fail' | 'warn' | 'skip';
export interface RuleResult {
  id: string;
  status: Status;
  message: string;
  details?: string[];
}
export interface CheckOptions {
  json: boolean;
  strict: boolean;
  quick: boolean;
  seeds: number;
  typecheck: boolean;
  bundle: boolean;
  runtime: boolean;
  tests: boolean;
  sandbox: boolean;
  timeoutSec: number;
  /** id expected by the caller (game:import passes the manifest id) */
  expectId?: string;
}
export interface CheckReport {
  tool: 'game-check';
  validatorVersion: number;
  sdkVersion: number;
  path: string;
  id: string;
  ok: boolean;
  strict: boolean;
  quick: boolean;
  durationMs: number;
  summary: Record<Status, number>;
  rules: RuleResult[];
  metrics: Record<string, unknown>;
}

class Rules {
  list: RuleResult[] = [];
  add(id: string, status: Status, message: string, details?: string[]) {
    const d = details?.filter(Boolean);
    this.list.push({id, status, message, ...(d && d.length ? {details: d.slice(0, 25).concat(d.length > 25 ? [`… ${d.length - 25} more`] : [])} : {})});
  }
  /** pass when no findings, else fail (or warn) with the findings as details */
  findings(id: string, findings: string[], okMsg: string, badMsg: string, level: 'fail' | 'warn' = 'fail') {
    if (findings.length === 0) this.add(id, 'pass', okMsg);
    else this.add(id, level, `${findings.length} ${badMsg}`, findings);
  }
}

const errMsg = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).split('\n')[0]!.slice(0, 300);

// ================================================================== CLI

export function parseArgs(argv: string[]): {dir: string | null; opts: CheckOptions} {
  const opts: CheckOptions = {
    json: false,
    strict: process.env.PERF === '1',
    quick: false,
    seeds: 0,
    typecheck: true,
    bundle: true,
    runtime: true,
    tests: true,
    sandbox: true,
    timeoutSec: 900,
  };
  let dir: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--json') opts.json = true;
    else if (a === '--strict') opts.strict = true;
    else if (a === '--quick') opts.quick = true;
    else if (a === '--seeds') opts.seeds = Math.max(1, Number(argv[++i]) || 0);
    else if (a === '--no-typecheck') opts.typecheck = false;
    else if (a === '--no-bundle') opts.bundle = false;
    else if (a === '--no-runtime') opts.runtime = false;
    else if (a === '--no-tests') opts.tests = false;
    else if (a === '--no-sandbox') opts.sandbox = false;
    else if (a === '--timeout-sec') opts.timeoutSec = Math.max(10, Number(argv[++i]) || 900);
    else if (a === '--expect-id') opts.expectId = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else dir = a;
  }
  if (!opts.seeds) opts.seeds = opts.quick ? 2 : 5;
  return {dir, opts};
}

// ================================================================== files + AST helpers

function listFiles(dir: string, base = dir, out: string[] = [], links: string[] = []): {files: string[]; links: string[]} {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.DS_Store') continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) links.push(relative(base, p));
    else if (st.isDirectory()) listFiles(p, base, out, links);
    else out.push(relative(base, p).split(sep).join('/'));
  }
  return {files: out, links};
}

type Node = {type: string; start: number; end: number; [k: string]: unknown};
type ViteMod = typeof import('vite');
let viteMod: ViteMod | null = null;
async function vite(): Promise<ViteMod> {
  return (viteMod ??= await import('vite'));
}

interface Parsed {
  file: string;
  code: string;
  program: Node;
  line(offset: number): number;
}

function parseFile(v: ViteMod, absPath: string, rel: string): Parsed {
  const code = readFileSync(absPath, 'utf8');
  const lang = rel.endsWith('.tsx') ? 'tsx' : 'ts';
  const res = v.parseSync(rel, code, {lang, sourceType: 'module'} as never) as unknown as {program: Node; errors: {message: string}[]};
  if (res.errors.length) throw new Error(`${rel}: parse error: ${res.errors[0]!.message}`);
  const starts = [0];
  for (let i = 0; i < code.length; i++) if (code.charCodeAt(i) === 10) starts.push(i + 1);
  const line = (off: number) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= off) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  return {file: rel, code, program: res.program, line};
}

/** keys holding TypeScript-only type syntax: never runtime references */
const TYPE_KEYS = new Set(['typeAnnotation', 'typeArguments', 'typeParameters', 'returnType', 'superTypeArguments', 'implements']);
const TYPE_DECLS = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration', 'TSDeclareFunction', 'TSModuleDeclaration', 'TSImportEqualsDeclaration']);

/** depth-first walk over runtime (non-type) nodes, with the parent and the parent key */
function walk(node: unknown, visit: (n: Node, parent: Node | null, key: string) => void, parent: Node | null = null, key = '') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const c of node) walk(c, visit, parent, key);
    return;
  }
  const n = node as Node;
  if (typeof n.type !== 'string') return;
  if (TYPE_DECLS.has(n.type)) return;
  if (n.type === 'ImportDeclaration' && n.importKind === 'type') return;
  visit(n, parent, key);
  for (const k of Object.keys(n)) {
    if (k === 'type' || k === 'start' || k === 'end' || TYPE_KEYS.has(k)) continue;
    const v = n[k];
    if (v && typeof v === 'object') walk(v, visit, n, k);
  }
}

/** is this Identifier a reference to a (possibly global) binding, not a property name / label / import name? */
function isReference(n: Node, parent: Node | null, key: string): boolean {
  if (!parent) return true;
  const t = parent.type;
  if ((t === 'MemberExpression' || t === 'StaticMemberExpression') && key === 'property' && !parent.computed) return false;
  if ((t === 'Property' || t === 'MethodDefinition' || t === 'PropertyDefinition' || t === 'AccessorProperty') && key === 'key' && !parent.computed) return false;
  if (t === 'ImportSpecifier' || t === 'ImportDefaultSpecifier' || t === 'ImportNamespaceSpecifier' || t === 'ExportSpecifier') return false;
  if (t === 'LabeledStatement' || t === 'BreakStatement' || t === 'ContinueStatement') return false;
  if (t === 'TSEnumMember' && key === 'id') return false;
  return true;
}

/** names declared anywhere in the file (approximation of scope: a local `location` shadows the global) */
function declaredNames(p: Parsed): Set<string> {
  const names = new Set<string>();
  const addPattern = (pat: unknown) => {
    walk(pat, (n, parent, key) => {
      if (n.type === 'Identifier' && !(parent && (parent.type === 'Property') && key === 'key' && !parent.computed)) names.add(n.name as string);
    });
  };
  walk(p.program, (n) => {
    if (n.type === 'VariableDeclarator') addPattern(n.id);
    else if ((n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression')) {
      if (n.id) addPattern(n.id);
      addPattern(n.params);
    } else if (n.type === 'ClassDeclaration' && n.id) addPattern(n.id);
    else if (n.type === 'CatchClause' && n.param) addPattern(n.param);
    else if (n.type === 'ImportSpecifier' || n.type === 'ImportDefaultSpecifier' || n.type === 'ImportNamespaceSpecifier') addPattern(n.local);
  });
  return names;
}

interface ImportRef {
  source: string;
  typeOnly: boolean;
  line: number;
  dynamic?: boolean;
}

function importsOf(p: Parsed): ImportRef[] {
  const out: ImportRef[] = [];
  for (const s of p.program.body as Node[]) {
    if (s.type === 'ImportDeclaration') {
      const specs = (s.specifiers as Node[]) ?? [];
      const typeOnly = s.importKind === 'type' || (specs.length > 0 && specs.every((x) => x.importKind === 'type'));
      out.push({source: (s.source as Node).value as string, typeOnly, line: p.line(s.start)});
    } else if ((s.type === 'ExportNamedDeclaration' || s.type === 'ExportAllDeclaration') && s.source) {
      out.push({source: (s.source as Node).value as string, typeOnly: s.exportKind === 'type', line: p.line(s.start)});
    }
  }
  return out;
}

/** string contents of a file: string literals and template quasis (not import sources, not JSX text) */
function stringsOf(p: Parsed): {text: string; line: number; node: Node; parent: Node | null; key: string}[] {
  const out: {text: string; line: number; node: Node; parent: Node | null; key: string}[] = [];
  walk(p.program, (n, parent, key) => {
    if (key === 'source' && parent && /Import|Export/.test(parent.type)) return;
    if (n.type === 'Literal' && typeof n.value === 'string') out.push({text: n.value, line: p.line(n.start), node: n, parent, key});
    else if (n.type === 'TemplateLiteral') {
      // one string per template, interpolations replaced by 0 (so `translate(${x}px)` is read as a whole)
      const text = (n.quasis as Node[]).map((q) => {
        const v = q.value as {raw: string; cooked?: string};
        return v.cooked ?? v.raw;
      }).join('0');
      out.push({text, line: p.line(n.start), node: n, parent, key});
    }
  });
  return out;
}

/** resolve a relative import inside the module dir to a module file (rel path), or null */
function resolveLocal(fromRel: string, source: string, files: Set<string>): string | null {
  if (!source.startsWith('./') && !source.startsWith('../')) return null;
  const base = join(dirname(fromRel), source).split(sep).join('/');
  if (base.startsWith('..')) return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`]) if (files.has(cand)) return cand;
  return null;
}

// ================================================================== static rules

const PURE_FORBIDDEN: Record<string, string> = {
  Date: 'wall clock: express time as explicit moves ({t:"tick"}) or read it from the move',
  performance: 'wall clock',
  window: 'DOM global',
  document: 'DOM global',
  globalThis: 'global object access',
  self: 'global object access',
  navigator: 'DOM global',
  location: 'DOM global',
  localStorage: 'storage',
  sessionStorage: 'storage',
  indexedDB: 'storage',
  fetch: 'network',
  XMLHttpRequest: 'network',
  WebSocket: 'network',
  EventSource: 'network',
  setTimeout: 'timer: time is a move, not a callback',
  setInterval: 'timer: time is a move, not a callback',
  setImmediate: 'timer',
  requestAnimationFrame: 'timer',
  queueMicrotask: 'scheduling',
  crypto: 'non-deterministic randomness: use the provided rng',
  process: 'Node global',
  require: 'CommonJS loader',
  eval: 'code from strings',
  Function: 'code from strings (Function constructor)',
  WeakRef: 'GC-dependent, non-deterministic',
  FinalizationRegistry: 'GC-dependent, non-deterministic',
  SharedArrayBuffer: 'shared memory',
  Atomics: 'shared memory',
  Worker: 'threads',
  importScripts: 'code loading',
  Intl: 'locale-dependent output differs between browsers and the Worker',
};
const PURE_LOCALE_MEMBERS = new Set(['localeCompare', 'toLocaleString', 'toLocaleLowerCase', 'toLocaleUpperCase', 'toLocaleDateString', 'toLocaleTimeString']);

const ENGINE_IMPORT_ALLOW: (string | RegExp)[] = [
  'zod',
  '../../shared/game-contract',
  '../../shared/rng',
  '../../shared/difficulty',
  '../_kit/search',
  /^\.\.\/_kit\/words(\/[\w./-]+)?$/,
];

function memberName(n: Node): {object: string | null; prop: string | null} {
  const obj = n.object as Node, prop = n.property as Node;
  return {
    object: obj?.type === 'Identifier' ? (obj.name as string) : null,
    prop: !n.computed && prop?.type === 'Identifier' ? (prop.name as string) : prop?.type === 'Literal' ? String(prop.value) : null,
  };
}

function checkPurity(files: Parsed[]): {purity: string[]; locale: string[]} {
  const purity: string[] = [];
  const locale: string[] = [];
  for (const p of files) {
    const declared = declaredNames(p);
    walk(p.program, (n, parent, key) => {
      const at = `${p.file}:${p.line(n.start)}`;
      if (n.type === 'Identifier' && isReference(n, parent, key)) {
        const name = n.name as string;
        const why = PURE_FORBIDDEN[name];
        if (why && !declared.has(name)) purity.push(`${at} \`${name}\` (${why})`);
      } else if (n.type === 'MemberExpression' || n.type === 'StaticMemberExpression') {
        const {object, prop} = memberName(n);
        if (object === 'Math' && prop === 'random') purity.push(`${at} \`Math.random\` (use the rng passed to generate())`);
        if (prop && PURE_LOCALE_MEMBERS.has(prop)) locale.push(`${at} \`.${prop}()\` is locale-dependent`);
      } else if (n.type === 'ImportExpression') purity.push(`${at} dynamic import()`);
      else if (n.type === 'MetaProperty') purity.push(`${at} import.meta`);
      else if (n.type === 'AssignmentExpression') {
        let left = n.left as Node | undefined;
        while (left && (left.type === 'MemberExpression' || left.type === 'StaticMemberExpression')) {
          const prop = left.property as Node;
          if (!left.computed && prop?.type === 'Identifier' && prop.name === 'prototype') {
            purity.push(`${at} prototype assignment (global side effect)`);
            break;
          }
          left = left.object as Node;
        }
      }
    });
  }
  return {purity, locale};
}

function checkEngineImports(files: Parsed[], local: Set<string>): string[] {
  const bad: string[] = [];
  for (const p of files) {
    for (const im of importsOf(p)) {
      const s = im.source;
      if (im.typeOnly && (s.startsWith('../../shared/') || s.startsWith('./'))) continue;
      if (resolveLocal(p.file, s, local)) {
        if (/\.tsx$|View/.test(s)) bad.push(`${p.file}:${im.line} engine code imports the View ('${s}')`);
        continue;
      }
      if (/^\.\/assets\/[\w./-]+\.json$/.test(s)) continue;
      if (ENGINE_IMPORT_ALLOW.some((a) => (typeof a === 'string' ? a === s : a.test(s)))) continue;
      bad.push(`${p.file}:${im.line} import '${s}' is not allowed in engine code`);
    }
  }
  return bad;
}

const SVG_ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan',
  'textPath', 'title', 'desc', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'filter', 'marker',
  'image', 'foreignObject', 'animate', 'animateTransform', 'animateMotion', 'set', 'metadata', 'switch', 'view', 'style',
  'canvas',
]);
const isFilterPrimitive = (name: string) => /^fe[A-Z]/.test(name);
const COLOR_ATTRS = new Set(['fill', 'stroke', 'color', 'stopColor', 'floodColor', 'lightingColor', 'background', 'backgroundColor', 'borderColor', 'outlineColor', 'caretColor']);
/** CSS named colours (CSS Color 4) */
const NAMED_COLORS = new Set(
  ('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue ' +
    'chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey ' +
    'darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray ' +
    'darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen ' +
    'fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
    'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen ' +
    'lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime ' +
    'limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue ' +
    'mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive ' +
    'olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum ' +
    'powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver ' +
    'skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white ' +
    'whitesmoke yellow yellowgreen'
  ).split(' '),
);
const HEX_RE = /(^|[\s:(,'"=])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![\w-])/;
const FN_COLOR_RE = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/;
/** a non-zero px length (`0px` is just zero) */
const PX_RE = /(?<![\w.-])-?(?!0+(?:\.0+)?px)(?:\d+\.?\d*|\.\d+)px\b/;
const DURATION_RE = /(?<![\w-])(?:\d+\.?\d*|\.\d+)m?s\b/;

function checkView(viewFiles: Parsed[], astryxVars: Set<string>, local: Set<string>) {
  const r = {
    imports: [] as string[],
    boardFrameImported: false,
    boardFrameUsed: false,
    elements: [] as string[],
    tokens: [] as string[],
    tokenNames: [] as string[],
    globalCss: [] as string[],
    network: [] as string[],
    storage: [] as string[],
    motion: [] as string[],
    motionUsed: false,
    reducedMotion: false,
    pointerBad: [] as string[],
    inputHandlers: 0,
    readOnly: false,
    keyboard: false,
    astryx: new Set<string>(),
  };
  for (const p of viewFiles) {
    for (const im of importsOf(p)) {
      const s = im.source;
      const at = `${p.file}:${im.line}`;
      if (/\.(css|scss|sass|less|styl)(\?.*)?$/.test(s)) {
        r.globalCss.push(`${at} imports stylesheet '${s}'`);
        continue;
      }
      if (s === 'react' || s === 'react/jsx-runtime') continue;
      if (s === '@astryxdesign/core') {
        r.imports.push(`${at} import from the deep path ('@astryxdesign/core/<Component>'), not the package root`);
        continue;
      }
      if (/^@astryxdesign\/core\/[A-Za-z][\w/.-]*$/.test(s)) {
        r.astryx.add(s.slice('@astryxdesign/core/'.length));
        continue;
      }
      if (/^\.\.\/\.\.\/shared\/(game-contract|rng|difficulty)$/.test(s)) continue;
      if (s.startsWith('../_kit/')) {
        if (/^\.\.\/_kit\/BoardFrame$/.test(s)) r.boardFrameImported = true;
        continue;
      }
      if (resolveLocal(p.file, s, local) || /^\.\/assets\/[\w./-]+$/.test(s)) continue;
      r.imports.push(`${at} import '${s}' is not allowed in a View (react, @astryxdesign/core/*, src/shared/{game-contract,rng,difficulty}, _kit, the module only)`);
    }
    const declared = declaredNames(p);
    const localVars = new Set<string>();
    for (const s of stringsOf(p)) for (const m of s.text.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) localVars.add(m[1]!);
    walk(p.program, (n, parent, key) => {
      const at = `${p.file}:${p.line(n.start)}`;
      if (n.type === 'JSXOpeningElement') {
        const name = n.name as Node;
        if (name.type === 'JSXIdentifier') {
          const tag = name.name as string;
          if (tag === 'BoardFrame') r.boardFrameUsed = true;
          if (/^[a-z]/.test(tag) && !SVG_ELEMENTS.has(tag) && !isFilterPrimitive(tag)) r.elements.push(`${at} <${tag}>: use an Astryx component for chrome, SVG for the board`);
        }
      } else if (n.type === 'JSXAttribute') {
        const nm = (n.name as Node).name as string;
        if (/^on(Mouse|Touch)/.test(nm)) r.pointerBad.push(`${at} ${nm}: use onPointer* or onClick (mouse + touch + pen)`);
        if (/^on(Pointer|Click)/.test(nm)) r.inputHandlers++;
        if (/^onKey(Down|Up|Press)$/.test(nm) || nm === 'tabIndex') r.keyboard = true;
        const val = n.value as Node | null;
        // colour attributes of intrinsic (SVG) elements only: `color="secondary"` on an Astryx component is a prop
        const owner = parent?.type === 'JSXOpeningElement' ? (parent.name as Node) : null;
        const intrinsic = owner?.type === 'JSXIdentifier' && /^[a-z]/.test(owner.name as string);
        if (intrinsic && val && val.type === 'Literal' && typeof val.value === 'string' && COLOR_ATTRS.has(nm)) {
          const v = val.value.trim();
          if (NAMED_COLORS.has(v.toLowerCase())) r.tokens.push(`${at} ${nm}="${v}": named colour, use a token`);
        }
      } else if (n.type === 'Property' && parent?.type === 'ObjectExpression') {
        const k = n.key as Node;
        const kname = k?.type === 'Identifier' ? (k.name as string) : k?.type === 'Literal' ? String(k.value) : '';
        const v = n.value as Node;
        if (COLOR_ATTRS.has(kname) && v?.type === 'Literal' && typeof v.value === 'string') {
          const s = v.value.trim();
          if (NAMED_COLORS.has(s.toLowerCase())) r.tokens.push(`${at} ${kname}: '${s}': named colour, use a token`);
        }
        if (/^(transition|animation)/.test(kname)) {
          r.motionUsed = true;
          if (v?.type === 'Literal' && typeof v.value === 'string') checkMotionValue(kname, v.value, at, r.motion);
        }
        if (kname === 'readOnly') r.readOnly = true;
      } else if (n.type === 'Identifier' && isReference(n, parent, key)) {
        const name = n.name as string;
        if (name === 'readOnly') r.readOnly = true;
        if (!declared.has(name)) {
          if (['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'].includes(name)) r.network.push(`${at} \`${name}\``);
          if (['localStorage', 'sessionStorage', 'indexedDB'].includes(name)) r.storage.push(`${at} \`${name}\``);
        }
        if (name === 'useReducedMotion' || name === 'usePrefersReducedMotion') r.reducedMotion = true;
      } else if (n.type === 'MemberExpression' || n.type === 'StaticMemberExpression') {
        const {object, prop} = memberName(n);
        if (prop === 'readOnly') r.readOnly = true;
        if (prop === 'sendBeacon' || (object === 'window' && prop === 'open')) r.network.push(`${at} \`${object ?? '…'}.${prop}\``);
        if (prop === 'cookie' && object === 'document') r.storage.push(`${at} document.cookie`);
        if (prop === 'insertRule' || prop === 'adoptedStyleSheets') r.globalCss.push(`${at} \`.${prop}\` injects global CSS`);
        if (prop === 'animate') r.motionUsed = true;
      } else if (n.type === 'ImportExpression') r.network.push(`${at} dynamic import()`);
      else if (n.type === 'CallExpression') {
        const callee = n.callee as Node;
        const args = n.arguments as Node[];
        const first = args?.[0];
        const calleeProp = callee && (callee.type === 'MemberExpression' || callee.type === 'StaticMemberExpression') ? memberName(callee).prop : null;
        if (calleeProp === 'addEventListener' && first?.type === 'Literal' && typeof first.value === 'string') {
          if (/^(mouse|touch)/.test(first.value)) r.pointerBad.push(`${at} addEventListener('${first.value}'): use pointer events`);
          if (/^key/.test(first.value)) r.keyboard = true;
          if (/^pointer|^click/.test(first.value)) r.inputHandlers++;
        }
        if (calleeProp === 'createElement' && first?.type === 'Literal' && (first.value === 'style' || first.value === 'link')) r.globalCss.push(`${at} createElement('${first.value}') injects global CSS`);
        if (calleeProp === 'matchMedia' && first?.type === 'Literal' && /prefers-reduced-motion/.test(String(first.value))) r.reducedMotion = true;
      }
    });
    for (const s of stringsOf(p)) {
      const at = `${p.file}:${s.line}`;
      const t = s.text;
      if (/https?:\/\/|^\/\/[a-z]/i.test(t) && !/^https?:\/\/www\.w3\.org\//.test(t)) r.network.push(`${at} external URL '${t.slice(0, 60)}'`);
      if (HEX_RE.test(t)) r.tokens.push(`${at} raw hex colour in '${t.trim().slice(0, 60)}'`);
      if (FN_COLOR_RE.test(t)) r.tokens.push(`${at} raw colour function in '${t.trim().slice(0, 60)}'`);
      if (PX_RE.test(pxScope(t))) r.tokens.push(`${at} px literal in '${t.trim().slice(0, 60)}' (use var(--spacing-*) / var(--radius-*), or SVG user units)`);
      if (/prefers-reduced-motion/.test(t)) r.reducedMotion = true;
      for (const m of t.matchAll(/var\(\s*(--[a-zA-Z0-9-]+)/g)) {
        const v = m[1]!;
        if (!astryxVars.has(v) && !v.startsWith('--pa-') && !localVars.has(v)) r.tokenNames.push(`${at} ${v} is not an Astryx token`);
      }
      if (/(transition|animation)\s*:|@keyframes/.test(t)) {
        r.motionUsed = true;
        for (const m of t.matchAll(/(transition|animation)\s*:\s*([^;}]+)/g)) checkMotionValue(m[1]!, m[2]!, at, r.motion);
        for (const kf of keyframeBodies(t)) {
          for (const pm of kf.matchAll(/([a-zA-Z-]+)\s*:/g)) {
            const prop = pm[1]!;
            if (!['transform', 'opacity', 'offset', 'animation-timing-function'].includes(prop)) r.motion.push(`${at} @keyframes animates '${prop}' (transform/opacity only)`);
          }
        }
      }
    }
  }
  if (r.motionUsed && !r.reducedMotion) r.motion.push('animations without a prefers-reduced-motion fallback (@media (prefers-reduced-motion:reduce) or matchMedia)');
  return r;
}

/**
 * The part of a string where px is NOT allowed: media-query features (breakpoints have no token) and CSS transform
 * functions (on SVG elements CSS px are user units: the board's own coordinate system) are removed first.
 */
function pxScope(t: string): string {
  return t
    .replace(/\((?:min-|max-)?(?:width|height|device-width|device-height)\s*:[^)]*\)/g, '')
    .replace(/\b(?:translate|translateX|translateY|translate3d)\([^)]*\)/g, '');
}

function* keyframeBodies(css: string): Generator<string> {
  const re = /@keyframes\s+[\w-]+\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css))) {
    let depth = 1, i = m.index + m[0].length;
    const start = i;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
      i++;
    }
    // drop the selectors (0%, from…) and keep declarations
    yield css.slice(start, i - 1).replace(/[\d.]+%|from|to/g, '');
  }
}

function checkMotionValue(prop: string, value: string, at: string, out: string[]) {
  const v = value.trim();
  if (/^(transition|transitionProperty|transition-property)$/.test(prop) || prop === 'transition') {
    for (const part of v.split(',')) {
      const first = (part.trim().split(/\s+/)[0] ?? '').replace(/!important$/, '');
      if (first && !['transform', 'opacity', 'none', 'translate', 'scale', 'rotate'].includes(first) && !first.startsWith('var(')) {
        out.push(`${at} transition of '${first}' (animate transform/opacity only)`);
      }
    }
  }
  if (DURATION_RE.test(v)) out.push(`${at} raw duration in '${v.slice(0, 60)}' (use var(--duration-*))`);
  if (/cubic-bezier\(|steps\(/.test(v)) out.push(`${at} raw easing in '${v.slice(0, 60)}' (use var(--ease-*))`);
}

/** index.ts: `export default {engine, meta, View}` (directly or through a const) wired to ./engine ./meta ./View */
function checkIndex(p: Parsed): string[] {
  const bad: string[] = [];
  const body = p.program.body as Node[];
  const imports = new Map<string, string>();
  for (const s of body) {
    if (s.type !== 'ImportDeclaration' || s.importKind === 'type') continue;
    for (const sp of s.specifiers as Node[]) imports.set((sp.local as Node).name as string, (s.source as Node).value as string);
  }
  const def = body.find((s) => s.type === 'ExportDefaultDeclaration');
  if (!def) return ['index.ts has no default export'];
  let obj = def.declaration as Node;
  while (obj && (obj.type === 'TSAsExpression' || obj.type === 'TSSatisfiesExpression')) obj = obj.expression as Node;
  if (obj?.type === 'Identifier') {
    const name = obj.name as string;
    let found: Node | null = null;
    for (const s of body) {
      if (s.type !== 'VariableDeclaration') continue;
      for (const d of s.declarations as Node[]) if ((d.id as Node).type === 'Identifier' && (d.id as Node).name === name) found = d.init as Node;
    }
    obj = found as Node;
    while (obj && (obj.type === 'TSAsExpression' || obj.type === 'TSSatisfiesExpression')) obj = obj.expression as Node;
  }
  if (!obj || obj.type !== 'ObjectExpression') return ['default export is not an object literal {engine, meta, View}'];
  const want: Record<string, string> = {engine: './engine', meta: './meta', View: './View'};
  const seen = new Set<string>();
  for (const prop of obj.properties as Node[]) {
    if (prop.type !== 'Property') continue;
    const k = (prop.key as Node).name as string;
    seen.add(k);
    const v = prop.value as Node;
    if (want[k] && v.type === 'Identifier') {
      const src = imports.get(v.name as string);
      if (src !== want[k]) bad.push(`${k} comes from '${src ?? 'a local value'}', expected '${want[k]}'`);
    } else if (want[k]) bad.push(`${k} must be an identifier imported from '${want[k]}'`);
  }
  for (const k of Object.keys(want)) if (!seen.has(k)) bad.push(`default export is missing '${k}'`);
  return bad;
}

/** the `id: '…'` of the exported meta (or engine) object literal, without running the code */
function staticId(p: Parsed | undefined): string | null {
  if (!p) return null;
  let id: string | null = null;
  walk(p.program, (n) => {
    if (id || n.type !== 'Property') return;
    const k = n.key as Node, v = n.value as Node;
    if (k?.type === 'Identifier' && k.name === 'id' && v?.type === 'Literal' && typeof v.value === 'string') id = v.value;
  });
  return id;
}

function astryxVarSet(): Set<string> {
  const set = new Set<string>();
  const files = [join(REPO, 'node_modules/@astryxdesign/core/dist/astryx.css')];
  for (const theme of ['theme-butter', 'theme-neutral']) {
    const d = join(REPO, 'node_modules/@astryxdesign', theme, 'dist');
    if (existsSync(d)) for (const f of readdirSync(d)) if (/\.(css|js)$/.test(f)) files.push(join(d, f));
  }
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const m of readFileSync(f, 'utf8').matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) set.add(m[1]!);
  }
  return set;
}

// ================================================================== mirror

interface Mirror {
  root: string;
  modDir: string;
  idPatched: boolean;
}

function buildMirror(srcDir: string, id: string): Mirror {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'game-check-')));
  const modDir = join(root, 'src/games', id);
  mkdirSync(modDir, {recursive: true});
  cpSync(srcDir, modDir, {recursive: true, filter: (s) => !/(^|[\\/])(node_modules|\.git|dist)$/.test(s) && !lstatSync(s).isSymbolicLink()});
  // link straight to the REAL paths: in a worktree whose node_modules is itself a symlink, a two-hop chain makes
  // the sandboxed child lstat the intermediate link, which lies outside its --allow-fs-read paths
  symlinkSync(realpathSync(join(REPO, 'node_modules')), join(root, 'node_modules'), 'dir');
  symlinkSync(realpathSync(join(REPO, 'src/games/_kit')), join(root, 'src/games/_kit'), 'dir');
  const shared = join(root, 'src/shared');
  mkdirSync(shared, {recursive: true});
  // only the public SDK contract (the same files the open-source SDK ships): a module that passes here passes in the
  // SDK and in the platform alike, and platform-internal shared code (protocol…) is not reachable from a game
  for (const f of SDK_SHARED_FILES) cpSync(join(REPO, 'src/shared', f), join(shared, f));
  // GameId is a closed union: extend it with the module id inside the mirror only
  let idPatched = false;
  const gen = join(shared, 'game-ids.generated.ts');
  if (existsSync(gen)) {
    const src = readFileSync(gen, 'utf8');
    if (src.includes(`'${id}'`)) idPatched = true;
    else {
      const next = src.replace(/(GAME_IDS\s*=\s*\[)/, `$1\n  '${id}',`);
      idPatched = next !== src;
      writeFileSync(gen, next);
    }
  } else {
    const gc = join(shared, 'game-contract.ts');
    const src = readFileSync(gc, 'utf8');
    if (src.includes(`'${id}'`)) idPatched = true;
    else {
      const next = src.replace(/(export const GAME_IDS\s*=\s*\[)/, `$1\n  '${id}',`);
      idPatched = next !== src;
      writeFileSync(gc, next);
    }
  }
  let compilerOptions: Record<string, unknown> = {};
  try {
    compilerOptions = (JSON.parse(readFileSync(join(REPO, 'tsconfig.json'), 'utf8')) as {compilerOptions: Record<string, unknown>}).compilerOptions;
  } catch {
    compilerOptions = {target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', jsx: 'react-jsx', strict: true, noEmit: true, skipLibCheck: true};
  }
  // the repo program gets Node types through scripts/ and vite typings; module tests (node:fs…) need them too
  const types = [...((compilerOptions.types as string[] | undefined) ?? [])];
  if (existsSync(join(REPO, 'node_modules/@types/node')) && !types.includes('node')) types.push('node');
  writeFileSync(join(root, 'tsconfig.json'), JSON.stringify({compilerOptions: {...compilerOptions, types, noEmit: true}, include: [`src/games/${id}`]}, null, 2));
  writeFileSync(
    join(root, 'gc-entry.ts'),
    [
      `export {engine} from './src/games/${id}/engine';`,
      `export {meta} from './src/games/${id}/meta';`,
      `export {createRng} from './src/shared/rng';`,
      `export * as dial from './src/shared/difficulty';`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(root, 'vitest.config.mjs'),
    `export default {test: {include: ['src/games/${id}/**/*.test.ts'], testTimeout: 60000}};\n`,
  );
  return {root, modDir, idPatched};
}

// ================================================================== typecheck, bundles, module tests

function runTypecheck(m: Mirror, id: string): {status: Status; message: string; details: string[]} {
  const tsc = join(REPO, 'node_modules/.bin/tsc');
  const res = spawnSync(tsc, ['-p', join(m.root, 'tsconfig.json'), '--pretty', 'false'], {cwd: m.root, encoding: 'utf8', timeout: 300_000});
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const prefix = `src/games/${id}/`;
  const lines = out.split('\n').filter((l) => /error TS\d+/.test(l));
  const mine = lines.filter((l) => l.startsWith(prefix)).map((l) => l.slice(prefix.length));
  const elsewhere = lines.length - mine.length;
  if (res.error) return {status: 'warn', message: `tsc could not run: ${errMsg(res.error)}`, details: []};
  if (mine.length) return {status: 'fail', message: `${mine.length} TypeScript error(s) in the module`, details: mine};
  return {
    status: 'pass',
    message: `no TypeScript errors in the module${elsewhere ? ` (${elsewhere} error(s) in platform files ignored)` : ''}${m.idPatched ? '' : ' (GameId could not be extended in the mirror)'}`,
    details: [],
  };
}

const EXTERNAL_PKG = /^(react|react-dom|zod|@astryxdesign|@stylexjs)(\/|$)/;

function externalFor(root: string) {
  const shared = join(root, 'src/shared') + sep;
  const kit = join(root, 'src/games/_kit') + sep;
  const kitReal = realpathSync(join(REPO, 'src/games/_kit')) + sep;
  return (id: string, importer: string | undefined) => {
    if (EXTERNAL_PKG.test(id)) return true;
    const abs = id.startsWith('.') && importer ? resolve(dirname(importer), id) : id;
    return abs.startsWith(shared) || abs.startsWith(kit) || abs.startsWith(kitReal) || abs === shared.slice(0, -1) || abs === kit.slice(0, -1);
  };
}

async function bundleSize(m: Mirror, entry: string): Promise<{gz: number; raw: number; imports: string[]}> {
  const v = await vite();
  const res = (await v.build({
    configFile: false,
    root: m.root,
    logLevel: 'silent',
    publicDir: false,
    oxc: {jsx: {runtime: 'automatic'}},
    build: {
      write: false,
      minify: true,
      lib: {entry, formats: ['es'], fileName: 'chunk'},
      rolldownOptions: {external: externalFor(m.root)},
    },
  } as never)) as unknown;
  const outputs = (Array.isArray(res) ? res : [res]).flatMap((r) => (r as {output: {type: string; code?: string; source?: string | Uint8Array; imports?: string[]}[]}).output);
  let gz = 0, raw = 0;
  const imports = new Set<string>();
  for (const o of outputs) {
    const buf = o.type === 'chunk' ? Buffer.from(o.code!) : Buffer.from(o.source as string);
    raw += buf.length;
    gz += gzipSync(buf, {level: 9}).length;
    for (const i of o.imports ?? []) imports.add(i);
  }
  return {gz, raw, imports: [...imports]};
}

async function buildRuntimeBundle(m: Mirror): Promise<string> {
  const v = await vite();
  const outDir = join(m.root, 'out');
  await v.build({
    configFile: false,
    root: m.root,
    logLevel: 'silent',
    publicDir: false,
    build: {
      write: true,
      outDir,
      emptyOutDir: true,
      minify: false,
      ssr: true,
      target: 'node22',
      rolldownOptions: {
        input: {'gc-entry': join(m.root, 'gc-entry.ts')},
        external: (id: string) => id === 'zod' || id.startsWith('zod/'),
        output: {format: 'es', entryFileNames: '[name].mjs'},
      },
    },
  } as never);
  return join(outDir, 'gc-entry.mjs');
}

function runModuleTests(m: Mirror): {status: Status; message: string; details: string[]} {
  const vitest = join(REPO, 'node_modules/vitest/vitest.mjs');
  const res = spawnSync(process.execPath, [vitest, 'run', '--root', m.root, '--config', join(m.root, 'vitest.config.mjs')], {
    cwd: m.root,
    encoding: 'utf8',
    timeout: 600_000,
    env: {...process.env, FORCE_COLOR: '0', NO_COLOR: '1'},
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const summary = out.split('\n').filter((l) => /Test Files|Tests\s/.test(l)).map((l) => l.trim());
  if (res.status === 0) return {status: 'pass', message: summary.join(' · ') || 'vitest passed', details: []};
  const fails = out.split('\n').filter((l) => /FAIL|AssertionError|Error:|✗|×/.test(l)).map((l) => l.trim()).slice(0, 20);
  return {status: 'fail', message: `vitest failed${summary.length ? `: ${summary.join(' · ')}` : ''}`, details: fails};
}

// ================================================================== runtime checks (run in the sandboxed child)

interface Loaded {
  engine: any;
  meta: any;
  createRng: (seed: string) => any;
  dial: {PRESET_LEVEL?: Record<string, number>; LEVEL_MAX?: number; planTimeLimit?: (est: number, level: number) => {capped: boolean}};
}
interface RuntimeOpts {
  strict: boolean;
  quick: boolean;
  seeds: number;
  expectedId: string;
}

const DIFFS = ['easy', 'medium', 'hard', 'expert'] as const;

/**
 * In the sandboxed child, zod is imported from its REAL file URL (passed by the parent): a bare 'zod' would resolve
 * through the script's own node_modules, which may be a symlink outside the --allow-fs-read paths (git worktrees).
 * It is the same module instance the engine bundle loads (ESM caches by real path).
 */
let ZOD_URL: string | null = null;
const loadZod = () => import(ZOD_URL ?? 'zod') as Promise<typeof import('zod')>;

/** null if `v` is plain JSON data (finite numbers, strings, booleans, null, arrays, plain objects), else the path */
export function jsonProblem(v: unknown, path = '$', stack: unknown[] = []): string | null {
  if (v === null) return null;
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return null;
    case 'number':
      return Number.isFinite(v) ? null : `${path} = ${v} (JSON turns it into null)`;
    case 'undefined':
      return `${path} is undefined (JSON drops it or turns it into null)`;
    case 'object': {
      if (stack.includes(v)) return `${path} is circular`;
      if (stack.length > 64) return `${path} nests deeper than 64 levels`;
      stack.push(v);
      try {
        if (Array.isArray(v)) {
          for (let i = 0; i < v.length; i++) {
            const p = jsonProblem(v[i], `${path}[${i}]`, stack);
            if (p) return p;
          }
          return null;
        }
        const proto = Object.getPrototypeOf(v);
        if (proto !== Object.prototype && proto !== null) return `${path} is a ${(v as object).constructor?.name ?? 'class instance'}, not a plain object/array`;
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
          if (x === undefined) continue;
          const p = jsonProblem(x, `${path}.${k}`, stack);
          if (p) return p;
        }
        return null;
      } finally {
        stack.pop();
      }
    }
    default:
      return `${path} is a ${typeof v}`;
  }
}

const jsonClone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const jsonEqual = (a: unknown, b: unknown) => isDeepStrictEqual(jsonClone(a), jsonClone(b));

function deepFreeze<T>(v: T): T {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    try {
      Object.freeze(v);
    } catch {
      return v; // typed arrays cannot be frozen; behaviour.json reports them
    }
    for (const x of Object.values(v as object)) deepFreeze(x);
  }
  return v;
}

const pct = (xs: number[], q: number) => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))]!;
};
const median = (xs: number[]) => pct(xs, 0.5);
const fmt = (ms: number) => (ms >= 100 ? ms.toFixed(0) : ms.toFixed(1));

interface ReplayResult {
  ok: boolean;
  reason?: string;
  states: unknown[];
  final: unknown;
  moves: number;
}

/** replay `moves` from init; every move must pass moveSchema (the server checks it) and apply() must accept it */
function replayMoves(engine: any, config: unknown, puzzle: unknown, moves: unknown[], keepStates = 0): ReplayResult {
  const ctx = {config, puzzle};
  let s = engine.init(puzzle, config);
  const states: unknown[] = [s];
  for (let k = 0; k < moves.length; k++) {
    const mv = moves[k];
    const parsed = engine.moveSchema.safeParse(mv);
    if (!parsed.success) return {ok: false, reason: `move #${k} ${JSON.stringify(mv)?.slice(0, 80)} fails moveSchema`, states, final: s, moves: k};
    const next = engine.apply(s, mv, ctx);
    if (next === null || next === undefined) return {ok: false, reason: `move #${k} ${JSON.stringify(mv)?.slice(0, 80)} is illegal (apply returned null)`, states, final: s, moves: k};
    s = next;
    if (states.length < keepStates) states.push(s);
  }
  const st = engine.status(s, ctx);
  if (!st?.done) return {ok: false, reason: `not done after ${moves.length} moves (progress ${st?.progress})`, states, final: s, moves: moves.length};
  return {ok: true, states, final: s, moves: moves.length};
}

export async function runtimeChecks(m: Loaded, o: RuntimeOpts): Promise<{rules: RuleResult[]; metrics: Record<string, unknown>}> {
  const R = new Rules();
  const metrics: Record<string, unknown> = {};
  const {engine, meta, createRng} = m;
  const factor = o.strict ? 1 : LOOSE_FACTOR;
  const PRESET_LEVEL = (m.dial?.PRESET_LEVEL ?? PRESET_LEVEL_FALLBACK) as Record<string, number>;
  const LEVEL_MAX = m.dial?.LEVEL_MAX ?? 150;
  const solveTimes: number[] = [];
  const timeSolve = (p: unknown, c: unknown) => {
    const t = performance.now();
    const moves = engine.solve(p, c);
    solveTimes.push(performance.now() - t);
    return moves;
  };
  const seed = (tag: string, i: number) => `gc:${o.expectedId}:${tag}:${i}`;
  const guard = (id: string, fn: () => void) => {
    try {
      fn();
    } catch (e) {
      R.add(id, 'fail', `threw ${errMsg(e)}`);
    }
  };

  // ---------------------------------------------------------------- contract
  if (!engine || typeof engine !== 'object') {
    R.add('contract.exports', 'fail', 'engine.ts does not export `engine`');
    return {rules: R.list, metrics};
  }
  const contractBad: string[] = [];
  for (const f of ['generate', 'init', 'apply', 'status', 'solve', 'fromLevel', 'estimateSolveSec', 'analyze']) {
    if (typeof engine[f] !== 'function') contractBad.push(`engine.${f} is missing`);
  }
  if (typeof engine.id !== 'string') contractBad.push('engine.id is not a string');
  if (!Number.isInteger(engine.version) || engine.version < 1) contractBad.push('engine.version must be an integer ≥ 1');
  for (const s of ['configSchema', 'moveSchema']) if (typeof engine[s]?.safeParse !== 'function') contractBad.push(`engine.${s} is not a zod schema`);
  for (const d of DIFFS) if (!engine.presets || !(d in engine.presets)) contractBad.push(`engine.presets.${d} is missing`);
  if (engine.secret && (typeof engine.secret.isSecret !== 'function' || typeof engine.secret.view !== 'function')) contractBad.push('engine.secret needs isSecret() and view()');
  metrics.engineVersion = engine.version;
  metrics.engineId = engine.id;
  R.findings('contract.exports', contractBad, 'engine implements the full contract', 'contract problem(s)');
  const core = ['generate', 'init', 'apply', 'status'].every((f) => typeof engine[f] === 'function') && typeof engine.configSchema?.safeParse === 'function' && typeof engine.moveSchema?.safeParse === 'function' && engine.presets;
  if (!core) {
    R.add('runtime', 'fail', 'core contract missing: behaviour checks skipped');
    return {rules: R.list, metrics};
  }

  const presets: Record<string, unknown> = {};
  guard('contract.presets', () => {
    const bad: string[] = [];
    const notes: string[] = [];
    for (const d of DIFFS) {
      const r = engine.configSchema.safeParse(engine.presets[d]);
      if (!r.success) bad.push(`${d}: ${r.error.issues.map((i: any) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`);
      else {
        presets[d] = r.data;
        if (!jsonEqual(r.data, engine.presets[d])) notes.push(`${d}: the schema changes the preset (defaults/transforms)`);
      }
    }
    if (bad.length) R.add('contract.presets', 'fail', `${bad.length} preset(s) rejected by configSchema`, bad);
    else R.add('contract.presets', notes.length ? 'warn' : 'pass', notes.length ? 'presets parse, but the schema rewrites some' : 'configSchema accepts all four presets', notes);
  });

  // ---------------------------------------------------------------- meta
  guard('meta.id', () => {
    const bad: string[] = [];
    if (!meta || typeof meta !== 'object') bad.push('meta.ts does not export `meta`');
    else {
      if (meta.id !== engine.id) bad.push(`meta.id '${meta.id}' ≠ engine.id '${engine.id}'`);
      if (engine.id !== o.expectedId) bad.push(`engine.id '${engine.id}' ≠ module id '${o.expectedId}'`);
    }
    R.findings('meta.id', bad, `ids match ('${engine.id}')`, 'id mismatch(es)');
  });
  if (meta && typeof meta === 'object') {
    guard('meta.copy', () => checkMetaCopy(meta, R));
    guard('meta.rules', () => {
      const rules = meta.rules;
      const [lo, hi] = BUDGETS.rulesCount;
      if (!Array.isArray(rules)) return R.add('meta.rules', 'fail', 'meta.rules is not an array');
      const empty = rules.filter((r: unknown) => typeof r !== 'string' || !r.trim()).length;
      const long = rules.filter((r: unknown) => typeof r === 'string' && r.length > 220);
      if (rules.length < lo || rules.length > hi || empty) R.add('meta.rules', 'fail', `${rules.length} rule(s)${empty ? `, ${empty} empty` : ''}: need ${lo}–${hi} non-empty items`);
      else if (long.length) R.add('meta.rules', 'warn', `${rules.length} rules, ${long.length} longer than 220 characters (phones)`, long.map((r: string) => r.slice(0, 80) + '…'));
      else R.add('meta.rules', 'pass', `${rules.length} rules`);
    });
    await guardAsync(R, 'meta.config-fields', async () => checkConfigFields(engine, meta, R));
    if (meta.realtime && typeof engine.validateTiming !== 'function') R.add('meta.copy', 'warn', 'meta.realtime is set but engine.validateTiming is missing (tick-rate anti-cheat)');
  }

  // ---------------------------------------------------------------- behaviour on presets
  const S = o.seeds;
  const detBad: string[] = [], jsonBad: string[] = [], solveBad: string[] = [], detNotes: string[] = [];
  const solved: {d: string; config: unknown; puzzle: unknown; moves: unknown[]}[] = [];
  for (const d of DIFFS) {
    const config = presets[d];
    if (config === undefined) continue;
    const seen = new Set<string>();
    for (let i = 0; i < S; i++) {
      try {
        const p1 = engine.generate(config, createRng(seed(d, i)));
        const p2 = engine.generate(config, createRng(seed(d, i)));
        if (!jsonEqual(p1, p2)) detBad.push(`${d}/seed ${i}: generate() differs for the same seed`);
        const jp = jsonProblem(p1, 'puzzle');
        if (jp) jsonBad.push(`${d}/seed ${i}: ${jp}`);
        const jc = jsonProblem(config, 'config');
        if (jc && i === 0) jsonBad.push(`${d}: ${jc}`);
        seen.add(JSON.stringify(p1));
        const s0 = engine.init(p1, config);
        if (!jsonEqual(s0, engine.init(p1, config))) detBad.push(`${d}/seed ${i}: init() differs for the same puzzle`);
        const js = jsonProblem(s0, 'state');
        if (js) jsonBad.push(`${d}/seed ${i}: ${js}`);
        const st0 = engine.status(s0, {config, puzzle: p1});
        if (st0.done) solveBad.push(`${d}/seed ${i}: the puzzle starts solved`);
        if (!(st0.progress >= 0 && st0.progress <= 1)) solveBad.push(`${d}/seed ${i}: progress ${st0.progress} outside 0..1`);
        const moves = timeSolve(p1, config);
        if (!Array.isArray(moves)) {
          solveBad.push(`${d}/seed ${i}: solve() returned ${moves === null ? 'null' : typeof moves}`);
          continue;
        }
        const r1 = replayMoves(engine, config, p1, moves, 400);
        if (!r1.ok) {
          solveBad.push(`${d}/seed ${i}: ${r1.reason}`);
          continue;
        }
        const r2 = replayMoves(engine, config, p1, moves);
        if (!jsonEqual(r1.final, r2.final)) detBad.push(`${d}/seed ${i}: replaying the same moves gives a different final state`);
        for (let k = 0; k < r1.states.length; k += r1.states.length > 200 ? 10 : 1) {
          const j = jsonProblem(r1.states[k], `state after move ${k}`);
          if (j) {
            jsonBad.push(`${d}/seed ${i}: ${j}`);
            break;
          }
        }
        const jm = jsonProblem(moves, 'moves');
        if (jm) jsonBad.push(`${d}/seed ${i}: ${jm}`);
        const fin = engine.status(r1.final, {config, puzzle: p1});
        if (fin.progress !== 1 && !(fin.progress >= 0.99)) detNotes.push(`${d}/seed ${i}: progress is ${fin.progress} when done (expected 1)`);
        solved.push({d, config, puzzle: p1, moves});
      } catch (e) {
        solveBad.push(`${d}/seed ${i}: threw ${errMsg(e)}`);
      }
    }
    if (S >= 3 && seen.size === 1) detNotes.push(`${d}: every seed gives the same puzzle (§6: more randomness, less pattern)`);
  }
  if (detBad.length) R.add('behaviour.determinism', 'fail', `${detBad.length} determinism failure(s)`, detBad);
  else R.add('behaviour.determinism', detNotes.length ? 'warn' : 'pass', detNotes.length ? 'deterministic, with notes' : `deterministic over 4 presets × ${S} seeds`, detNotes);
  R.findings('behaviour.json', jsonBad, 'config, puzzles, states and moves are plain JSON', 'JSON problem(s)');
  R.findings('behaviour.solve', solveBad, `solve() replays to done on 4 presets × ${S} seeds`, 'solve failure(s)');

  // ---------------------------------------------------------------- no mutation
  guard('behaviour.no-mutation', () => {
    const bad: string[] = [];
    const notes: string[] = [];
    for (const d of ['medium', 'expert']) {
      const config = presets[d];
      if (config === undefined) continue;
      const fresh = engine.generate(config, createRng(seed(`mut-${d}`, 0)));
      const moves = engine.solve(jsonClone(fresh), jsonClone(config)) as unknown[] | null;
      const p = deepFreeze(jsonClone(fresh));
      const c = deepFreeze(jsonClone(config));
      const ctx = deepFreeze({config: c, puzzle: p});
      const call = (what: string, fn: () => unknown) => {
        try {
          return fn();
        } catch (e) {
          bad.push(`${d}: ${what} threw on frozen input (${errMsg(e)}): it mutates its input`);
          return undefined;
        }
      };
      call('analyze()', () => engine.analyze?.(p, c));
      call('solve()', () => engine.solve?.(p, c));
      let s = call('init()', () => engine.init(p, c));
      if (s === undefined) continue;
      deepFreeze(s);
      call('status()', () => engine.status(s, ctx));
      for (const mv of (moves ?? []).slice(0, 300)) {
        const before = JSON.stringify(s);
        const fm = deepFreeze(jsonClone(mv));
        const next = call(`apply(${JSON.stringify(mv).slice(0, 60)})`, () => engine.apply(s, fm, ctx));
        if (JSON.stringify(s) !== before) bad.push(`${d}: apply() changed its input state`);
        if (next === undefined || next === null) break;
        if (next === s) notes.push(`${d}: apply() returned the same state object (return a new state)`);
        s = deepFreeze(next);
        call('status()', () => engine.status(s, ctx));
        if (bad.length) break;
      }
      if (!jsonEqual(p, fresh)) bad.push(`${d}: the puzzle changed during play`);
    }
    if (bad.length) R.add('behaviour.no-mutation', 'fail', `${bad.length} mutation(s)`, [...new Set(bad)]);
    else R.add('behaviour.no-mutation', notes.length ? 'warn' : 'pass', notes.length ? 'no mutation, with notes' : 'inputs stay untouched (deep-frozen run)', [...new Set(notes)]);
  });

  // ---------------------------------------------------------------- illegal / fuzzed moves
  guard('behaviour.illegal-moves', () => {
    const rng = createRng(seed('fuzz', 0));
    const pool = solved.filter((x) => x.moves.length > 0);
    if (!pool.length) return R.add('behaviour.illegal-moves', 'skip', 'no solved puzzle to fuzz');
    const templates = pool.flatMap((x) => x.moves).slice(0, 2000);
    const throws: string[] = [];
    const badState: string[] = [];
    let tried = 0, accepted = 0, rejected = 0;
    const N = o.quick ? 120 : 400;
    for (let i = 0; i < N * 3 && tried < N; i++) {
      const base = pool[rng.int(0, pool.length - 1)]!;
      const states = replayMoves(engine, base.config, base.puzzle, base.moves, 60).states;
      const state = states[rng.int(0, states.length - 1)];
      const mv = mutateMove(rng.pick(templates), templates, rng);
      if (!engine.moveSchema.safeParse(mv).success) continue;
      tried++;
      try {
        const next = engine.apply(state, mv, {config: base.config, puzzle: base.puzzle});
        if (next === null) rejected++;
        else if (next === undefined) badState.push(`apply(${JSON.stringify(mv).slice(0, 60)}) returned undefined (return null for illegal moves)`);
        else {
          accepted++;
          const j = jsonProblem(next, 'state');
          if (j) badState.push(`apply(${JSON.stringify(mv).slice(0, 60)}) → ${j}`);
          engine.status(next, {config: base.config, puzzle: base.puzzle});
        }
      } catch (e) {
        throws.push(`apply(${JSON.stringify(mv).slice(0, 80)}) threw ${errMsg(e)}`);
      }
    }
    // a move after the win
    const after: string[] = [];
    for (const x of pool.slice(0, 4)) {
      const r = replayMoves(engine, x.config, x.puzzle, x.moves);
      try {
        if (engine.apply(r.final, x.moves[0], {config: x.config, puzzle: x.puzzle}) !== null) after.push(`${x.d}: a move after the win is accepted`);
      } catch (e) {
        throws.push(`apply() after the win threw ${errMsg(e)}`);
      }
    }
    metrics.fuzz = {tried, accepted, rejected};
    const bad = [...new Set([...throws, ...badState])];
    if (bad.length) R.add('behaviour.illegal-moves', 'fail', `${bad.length} problem(s) over ${tried} fuzzed schema-valid moves`, bad);
    else R.add('behaviour.illegal-moves', 'pass', `${tried} fuzzed schema-valid moves: ${rejected} rejected with null, ${accepted} accepted, none threw${after.length ? `; note: ${after[0]}` : ''}`);
  });

  // ---------------------------------------------------------------- random in-bounds configs (§2: every combination generates)
  await guardAsync(R, 'behaviour.random-configs', async () => {
    const {z} = await loadZod();
    let js: any;
    try {
      js = z.toJSONSchema(engine.configSchema, {io: 'input', unrepresentable: 'any'});
    } catch (e) {
      return R.add('behaviour.random-configs', 'warn', `configSchema cannot be described (${errMsg(e)}): skipped`);
    }
    const props: Record<string, any> = js?.properties ?? {};
    const rng = createRng(seed('random-config', 0));
    const N = o.quick ? 6 : 20;
    const deadline = performance.now() + (o.quick ? 30_000 : 90_000);
    const bad: string[] = [];
    let ran = 0, skippedTime = 0;
    for (let i = 0; i < N; i++) {
      if (performance.now() > deadline) {
        skippedTime = N - i;
        break;
      }
      let cfg: Record<string, unknown> | null = null;
      for (let attempt = 0; attempt < 12 && !cfg; attempt++) {
        const base = jsonClone(presets[rng.pick(DIFFS.filter((d) => presets[d] !== undefined))] ?? {}) as Record<string, unknown>;
        for (const [k, sch] of Object.entries(props)) {
          if (!rng.bool(0.6)) continue;
          const v = randomValue(unwrapNullable(sch), rng);
          if (v !== undefined) base[k] = v;
        }
        const r = engine.configSchema.safeParse(base);
        if (r.success) cfg = r.data;
      }
      if (!cfg) continue;
      ran++;
      try {
        const p = engine.generate(cfg, createRng(seed('random', i)));
        const moves = timeSolve(p, cfg);
        if (!Array.isArray(moves)) bad.push(`${JSON.stringify(cfg).slice(0, 120)}: solve() returned ${moves}`);
        else {
          const r = replayMoves(engine, cfg, p, moves);
          if (!r.ok) bad.push(`${JSON.stringify(cfg).slice(0, 120)}: ${r.reason}`);
        }
      } catch (e) {
        bad.push(`${JSON.stringify(cfg).slice(0, 120)}: threw ${errMsg(e)}`);
      }
    }
    const tail = skippedTime ? ` (${skippedTime} skipped: time cap)` : '';
    if (bad.length) R.add('behaviour.random-configs', 'fail', `${bad.length}/${ran} random in-bounds configs failed${tail}`, bad);
    else if (!ran) R.add('behaviour.random-configs', 'warn', 'could not build a schema-valid random config');
    else R.add('behaviour.random-configs', 'pass', `${ran} random in-bounds configs generate solvable puzzles${tail}`);
  });

  // ---------------------------------------------------------------- secret mode
  guard('behaviour.secret', () => {
    if (!engine.secret) return R.add('behaviour.secret', 'skip', 'not a secret-mode game');
    const bad: string[] = [];
    let secretCount = 0;
    for (const x of solved) {
      if (!engine.secret.isSecret(x.config)) continue;
      secretCount++;
      const ctx = {config: x.config, puzzle: x.puzzle};
      const r = replayMoves(engine, x.config, x.puzzle, x.moves, 50);
      for (const s of r.states) {
        const v = engine.secret.view(s, ctx);
        const j = jsonProblem(v, 'view');
        if (j) bad.push(`${x.d}: ${j}`);
        const kb = JSON.stringify(v).length / 1024;
        if (kb > BUDGETS.secretViewKB) bad.push(`${x.d}: view is ${kb.toFixed(1)} KB (> ${BUDGETS.secretViewKB} KB)`);
        if (engine.secret.predict && x.moves[0] !== undefined) {
          const pv = engine.secret.predict(v, x.moves[0]);
          if (pv !== null) {
            const jp = jsonProblem(pv, 'predict()');
            if (jp) bad.push(`${x.d}: ${jp}`);
          }
        }
        if (bad.length > 5) break;
      }
    }
    if (bad.length) R.add('behaviour.secret', 'fail', `${bad.length} secret-mode problem(s)`, [...new Set(bad)]);
    else R.add('behaviour.secret', 'pass', `${secretCount} secret puzzle(s): views are JSON-safe and small (secrecy itself needs a game test, docs/GAME-SDK.md §3.3)`);
  });

  // ---------------------------------------------------------------- dial
  const hasDial = typeof engine.fromLevel === 'function';
  const hasEst = typeof engine.estimateSolveSec === 'function';
  const hasAnalyze = typeof engine.analyze === 'function';
  const dialConfigs: unknown[] = [];
  if (!hasDial) {
    for (const id of ['dial.schema', 'dial.anchors', 'dial.monotone', 'dial.calibration', 'dial.score', 'dial.solvable']) R.add(id, 'fail', 'engine.fromLevel is missing (docs/DIFFICULTY.md §9)');
  } else {
    guard('dial.schema', () => {
      const bad: string[] = [];
      for (let L = 1; L <= LEVEL_MAX; L++) {
        const c = engine.fromLevel(L);
        dialConfigs[L] = c;
        const r = engine.configSchema.safeParse(c);
        if (!r.success) bad.push(`L${L}: ${r.error.issues.map((i: any) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ')}`);
        else dialConfigs[L] = r.data;
        if (!jsonEqual(c, engine.fromLevel(L))) bad.push(`L${L}: fromLevel is not deterministic`);
        const j = jsonProblem(c, 'config');
        if (j) bad.push(`L${L}: ${j}`);
      }
      R.findings('dial.schema', bad, `fromLevel(1..${LEVEL_MAX}) passes configSchema, deterministic`, 'level(s) rejected');
    });
    guard('dial.anchors', () => {
      const bad: string[] = [];
      const notes: string[] = [];
      for (const d of DIFFS) {
        const a = dialConfigs[PRESET_LEVEL[d]!] as Record<string, unknown> | undefined, p = presets[d] as Record<string, unknown> | undefined;
        if (!a || !p) continue;
        if (jsonEqual(a, p)) continue;
        const diffs = configDiff(p, a);
        const far = diffs.filter((x) => !x.close);
        const estNote = hasEst ? (() => {
          const ea = engine.estimateSolveSec(a), ep = engine.estimateSolveSec(p);
          return {ok: Math.abs(ea - ep) <= 0.2 * Math.max(1, ep), text: `estimate ${fmt(ea)} s vs preset ${fmt(ep)} s`};
        })() : {ok: true, text: ''};
        const line = `${d} (L${PRESET_LEVEL[d]}): ${diffs.map((x) => x.text).join(', ')}${estNote.text ? `; ${estNote.text}` : ''}`;
        if (far.length || !estNote.ok) bad.push(line);
        else notes.push(line);
      }
      if (bad.length) R.add('dial.anchors', 'fail', `${bad.length} preset anchor(s) off`, bad);
      else R.add('dial.anchors', notes.length ? 'pass' : 'pass', notes.length ? 'anchors close to the presets' : 'fromLevel hits the four presets exactly', notes);
    });
  }

  const scoreByLevel = new Map<number, number[]>();
  const genTimes = new Map<string, number[]>();
  const secretTimes: number[] = [];
  const timedGenerate = (label: string, config: unknown, s: string) => {
    const t0 = performance.now();
    const p = engine.generate(config, createRng(s));
    const t1 = performance.now();
    const rep = hasAnalyze ? engine.analyze(p, config) : null;
    const t2 = performance.now();
    if (!genTimes.has(label)) genTimes.set(label, []);
    genTimes.get(label)!.push(t2 - t0);
    if (engine.secret?.isSecret?.(config)) secretTimes.push(t1 - t0);
    return {p, rep};
  };

  if (hasDial && dialConfigs.length) {
    guard('dial.monotone', () => {
      const bad: string[] = [];
      const notes: string[] = [];
      if (hasEst) {
        let prev = -Infinity;
        for (let L = 1; L <= LEVEL_MAX; L++) {
          const e = engine.estimateSolveSec(dialConfigs[L]);
          if (!(Number.isFinite(e) && e > 0)) bad.push(`L${L}: estimateSolveSec = ${e}`);
          if (e < prev - 1e-9) bad.push(`L${L}: estimateSolveSec drops ${fmt(prev)} → ${fmt(e)} s`);
          prev = Math.max(prev, e);
        }
      }
      // knob directions: a numeric knob that both rises and falls along the dial is suspicious
      const keys = new Set<string>();
      for (let L = 1; L <= LEVEL_MAX; L++) for (const k of Object.keys((dialConfigs[L] ?? {}) as object)) keys.add(k);
      for (const k of keys) {
        let up = false, down = false, flips = 0;
        let prev: unknown = undefined;
        for (let L = 1; L <= LEVEL_MAX; L++) {
          const v = (dialConfigs[L] as Record<string, unknown>)?.[k];
          if (prev !== undefined && v !== undefined) {
            if (typeof v === 'number' && typeof prev === 'number') {
              if (v > prev) up = true;
              if (v < prev) down = true;
            } else if (!isDeepStrictEqual(v, prev)) flips++;
          }
          prev = v;
        }
        if (up && down) notes.push(`knob '${k}' both rises and falls along the dial`);
        if (flips > 2) notes.push(`knob '${k}' changes ${flips} times along the dial`);
      }
      // median analyze score on a grid (noise ≤ 5)
      if (hasAnalyze) {
        const grid = [...new Set([...DIAL_SCORE_LEVELS, 25, 50, 75, 100, 125])].filter((L) => L <= LEVEL_MAX).sort((a, b) => a - b);
        const seeds = o.quick ? 3 : 5;
        let prevMed = -Infinity, prevL = 0;
        for (const L of grid) {
          const scores: number[] = [];
          for (let i = 0; i < seeds; i++) {
            const {rep} = timedGenerate(`L${L}`, dialConfigs[L], seed(`dial-${L}`, i));
            if (typeof rep?.score === 'number') scores.push(rep.score);
          }
          scoreByLevel.set(L, scores);
          if (!scores.length) continue;
          const med = median(scores);
          if (med < prevMed - 5) bad.push(`median score drops ${prevMed} (L${prevL}) → ${med} (L${L})`);
          if (med > prevMed) [prevMed, prevL] = [med, L];
        }
      }
      if (bad.length) R.add('dial.monotone', 'fail', `${bad.length} monotonicity failure(s)`, [...bad, ...notes]);
      else R.add('dial.monotone', notes.length ? 'warn' : 'pass', notes.length ? 'estimate and score are monotone; knob notes' : 'estimateSolveSec and the median score never decrease', notes);
    });
    guard('dial.calibration', () => {
      if (!hasEst) return R.add('dial.calibration', 'fail', 'engine.estimateSolveSec is missing');
      const bad: string[] = [];
      const ee = engine.estimateSolveSec(presets.easy), ex = engine.estimateSolveSec(presets.expert);
      const [e0, e1] = BUDGETS.easySec, [x0, x1] = BUDGETS.expertSec;
      if (!(ee >= e0 && ee <= e1)) bad.push(`easy preset estimate ${fmt(ee)} s, expected ${e0}–${e1} s`);
      if (!(ex >= x0 && ex <= x1)) bad.push(`expert preset estimate ${fmt(ex)} s, expected ${x0}–${x1} s`);
      const e150 = engine.estimateSolveSec(dialConfigs[LEVEL_MAX]);
      const plan = m.dial?.planTimeLimit?.(e150, LEVEL_MAX);
      if (plan?.capped) bad.push(`level ${LEVEL_MAX} estimate ${fmt(e150)} s × Siêu khó buffer exceeds the 3600 s cap`);
      metrics.estimates = {easy: ee, medium: engine.estimateSolveSec(presets.medium), hard: engine.estimateSolveSec(presets.hard), expert: ex, L150: e150};
      R.findings('dial.calibration', bad, `easy ${fmt(ee)} s, expert ${fmt(ex)} s, L${LEVEL_MAX} ${fmt(e150)} s`, 'calibration problem(s)');
    });
    guard('dial.score', () => {
      if (!hasAnalyze) return R.add('dial.score', 'fail', 'engine.analyze is missing');
      const bad: string[] = [];
      const got: string[] = [];
      for (const L of DIAL_SCORE_LEVELS.filter((x) => x <= LEVEL_MAX)) {
        const scores = scoreByLevel.get(L) ?? [];
        if (!scores.length) {
          bad.push(`L${L}: analyze() returned no score`);
          continue;
        }
        const med = median(scores);
        got.push(`L${L}→${med}`);
        if (Math.abs(med - L) > BUDGETS.scoreTolerance) bad.push(`L${L}: median score ${med} (±${BUDGETS.scoreTolerance} allowed)`);
      }
      metrics.dialScores = Object.fromEntries([...scoreByLevel].map(([L, s]) => [L, median(s)]));
      if (bad.length) R.add('dial.score', 'fail', `${bad.length} level(s) off the scale`, [...bad, `measured: ${got.join(' ')}`]);
      else R.add('dial.score', 'pass', got.join(' '));
    });
    guard('dial.solvable', () => {
      if (typeof engine.solve !== 'function') return R.add('dial.solvable', 'fail', 'engine.solve is missing');
      const bad: string[] = [];
      const seeds = o.quick ? 2 : 3;
      for (const L of DIAL_SOLVE_LEVELS.filter((x) => x <= LEVEL_MAX)) {
        for (let i = 0; i < seeds; i++) {
          try {
            const {p} = timedGenerate(`L${L}`, dialConfigs[L], seed(`solve-${L}`, i));
            const moves = timeSolve(p, dialConfigs[L]);
            if (!Array.isArray(moves)) bad.push(`L${L}/seed ${i}: solve() returned ${moves}`);
            else {
              const r = replayMoves(engine, dialConfigs[L], p, moves);
              if (!r.ok) bad.push(`L${L}/seed ${i}: ${r.reason}`);
            }
          } catch (e) {
            bad.push(`L${L}/seed ${i}: threw ${errMsg(e)}`);
          }
        }
      }
      R.findings('dial.solvable', bad, `solve() replays to done on ${DIAL_SOLVE_LEVELS.length} levels × ${seeds} seeds`, 'failure(s)');
    });
  }

  // ---------------------------------------------------------------- perf
  guard('perf.generate', () => {
    const samples = o.quick ? 5 : 12;
    const configs: [string, unknown][] = DIFFS.filter((d) => presets[d] !== undefined).map((d) => [d, presets[d]]);
    if (hasDial && dialConfigs[LEVEL_MAX]) configs.push([`L${LEVEL_MAX}`, dialConfigs[LEVEL_MAX]], ['L120', dialConfigs[120]]);
    for (const [label, cfg] of configs) for (let i = 0; i < samples; i++) timedGenerate(label, cfg, seed(`perf-${label}`, i));
    const rows: string[] = [];
    const bad: string[] = [];
    let worst = 0;
    const per: Record<string, {p95: number; max: number}> = {};
    for (const [label, ts] of genTimes) {
      const p95 = pct(ts, 0.95), max = Math.max(...ts);
      per[label] = {p95: +p95.toFixed(2), max: +max.toFixed(2)};
      worst = Math.max(worst, max);
      rows.push(`${label}: p95 ${fmt(p95)} ms, max ${fmt(max)} ms`);
      if (p95 > BUDGETS.generateP95Ms * factor) bad.push(`${label}: p95 ${fmt(p95)} ms > ${BUDGETS.generateP95Ms * factor} ms`);
      if (o.strict && max > BUDGETS.generateMaxMs) bad.push(`${label}: max ${fmt(max)} ms > ${BUDGETS.generateMaxMs} ms`);
    }
    metrics.generateMs = per;
    const worstP95 = Math.max(...Object.values(per).map((x) => x.p95));
    if (bad.length) R.add('perf.generate', 'fail', `generate+analyze over budget${o.strict ? ' (strict)' : ` (asserting ${LOOSE_FACTOR}× budget)`}`, [...bad, ...rows]);
    else R.add('perf.generate', worst > BUDGETS.generateMaxMs ? 'warn' : 'pass', `worst p95 ${fmt(worstP95)} ms (budget ${BUDGETS.generateP95Ms} ms), worst single ${fmt(worst)} ms (budget ${BUDGETS.generateMaxMs} ms${o.strict ? '' : ', logged only'})`, rows);
  });
  guard('perf.secret', () => {
    if (!engine.secret) return R.add('perf.secret', 'skip', 'not a secret-mode game');
    if (!secretTimes.length) return R.add('perf.secret', 'skip', 'no secret config among the presets / dial samples');
    const p95 = pct(secretTimes, 0.95);
    metrics.secretGenerateP95Ms = +p95.toFixed(2);
    const lim = BUDGETS.secretGenerateMs * factor;
    R.add('perf.secret', p95 > lim ? 'fail' : 'pass', `secret generate p95 ${fmt(p95)} ms over ${secretTimes.length} samples (budget ${BUDGETS.secretGenerateMs} ms${o.strict ? '' : `, asserting < ${lim}`})`);
  });
  guard('perf.solve', () => {
    if (!solveTimes.length) return R.add('perf.solve', 'skip', 'solve() never ran');
    const p95 = pct(solveTimes, 0.95), max = Math.max(...solveTimes);
    metrics.solveMs = {p95: +p95.toFixed(1), max: +max.toFixed(1), n: solveTimes.length};
    const lim = BUDGETS.solveMs * factor;
    const fail = p95 > lim || (o.strict && max > BUDGETS.solveMs);
    R.add('perf.solve', fail ? 'fail' : 'pass', `solve() p95 ${fmt(p95)} ms, max ${fmt(max)} ms over ${solveTimes.length} calls (budget ${BUDGETS.solveMs} ms)`);
  });
  guard('perf.apply', () => {
    const cfg = (hasDial && dialConfigs[LEVEL_MAX]) || presets.expert;
    const p = engine.generate(cfg, createRng(seed('apply', 0)));
    const moves = engine.solve?.(p, cfg) as unknown[] | null;
    if (!Array.isArray(moves) || !moves.length) return R.add('perf.apply', 'skip', 'no solution moves to replay');
    const ctx = {config: cfg, puzzle: p};
    let applies = 0;
    const t0 = performance.now();
    while (applies < 20_000 && performance.now() - t0 < 4000) {
      let s = engine.init(p, cfg);
      for (const mv of moves) {
        const next = engine.apply(s, mv, ctx);
        applies++;
        if (next === null) break;
        s = next;
      }
    }
    const meanUs = ((performance.now() - t0) * 1000) / applies;
    metrics.applyMeanUs = +meanUs.toFixed(2);
    const lim = BUDGETS.applyMeanUs * factor;
    R.add('perf.apply', meanUs > lim ? 'fail' : 'pass', `apply() mean ${meanUs.toFixed(1)} µs over ${applies} applies (${moves.length}-move log at the hardest config; budget ${BUDGETS.applyMeanUs} µs${o.strict ? '' : `, asserting < ${lim}`})`);
  });

  return {rules: R.list, metrics};
}

async function guardAsync(R: Rules, id: string, fn: () => Promise<void> | void) {
  try {
    await fn();
  } catch (e) {
    R.add(id, 'fail', `threw ${errMsg(e)}`);
  }
}

function mutateMove(mv: unknown, templates: unknown[], rng: any): unknown {
  const tweak = (v: unknown, depth: number): unknown => {
    if (typeof v === 'number') {
      const r = rng.next();
      if (r < 0.35) return v + rng.int(-3, 3);
      if (r < 0.55) return rng.int(-2, Math.max(4, Math.abs(v) * 3 + 5));
      if (r < 0.65) return Number.isInteger(v) ? rng.int(0, 1000) : v * 10;
      return v;
    }
    if (typeof v === 'boolean') return rng.bool(0.3) ? !v : v;
    if (typeof v === 'string') {
      if (rng.bool(0.25)) {
        const other = templates[rng.int(0, templates.length - 1)];
        if (other && typeof other === 'object') {
          const strs = Object.values(other as object).filter((x) => typeof x === 'string');
          if (strs.length) return rng.pick(strs);
        }
      }
      return v;
    }
    if (Array.isArray(v)) return depth > 4 ? v : v.map((x) => tweak(x, depth + 1));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, tweak(x, depth + 1)]));
    return v;
  };
  return tweak(jsonClone(mv), 0);
}

function unwrapNullable(s: any): any {
  if (s?.anyOf) {
    const alts = (s.anyOf as any[]).filter((x) => x?.type !== 'null');
    if (alts.length === 1) return alts[0];
    const consts = (s.anyOf as any[]).filter((x) => 'const' in (x ?? {})).map((x) => x.const);
    if (consts.length) return {enum: consts};
  }
  return s;
}

function randomValue(s: any, rng: any): unknown {
  if (!s) return undefined;
  if (Array.isArray(s.enum) && s.enum.length) return rng.pick(s.enum);
  if ('const' in s) return s.const;
  if (s.type === 'boolean') return rng.bool();
  if (s.type === 'integer' || s.type === 'number') {
    const lo = Number.isFinite(s.minimum) ? s.minimum : Number.isFinite(s.exclusiveMinimum) ? s.exclusiveMinimum + 1 : 0;
    const hi = Number.isFinite(s.maximum) ? s.maximum : Number.isFinite(s.exclusiveMaximum) ? s.exclusiveMaximum - 1 : lo + 20;
    if (hi < lo) return undefined;
    return s.type === 'integer' ? rng.int(Math.ceil(lo), Math.floor(hi)) : lo + rng.next() * (hi - lo);
  }
  return undefined; // strings (image keys, text), arrays, objects: keep the preset value
}

function configDiff(preset: Record<string, unknown>, at: Record<string, unknown>): {text: string; close: boolean}[] {
  const out: {text: string; close: boolean}[] = [];
  for (const k of new Set([...Object.keys(preset), ...Object.keys(at)])) {
    const a = preset[k], b = at[k];
    if (isDeepStrictEqual(a, b)) continue;
    const close = typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= Math.max(1, 0.15 * Math.abs(a));
    out.push({text: `${k}: preset ${JSON.stringify(a)} vs ${JSON.stringify(b)}`, close});
  }
  return out;
}

const VI_RE = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
/** distinctive English words (not Vietnamese words like "to"), with Unicode-aware boundaries */
const EN_RE = /(?<!\p{L})(the|and|you|your|click|tap|with|moves?|wins?|when|board|player)(?!\p{L})/iu;

function checkMetaCopy(meta: any, R: Rules) {
  const bad: string[] = [];
  const notes: string[] = [];
  const name = meta.name, tagline = meta.tagline, rules: unknown[] = Array.isArray(meta.rules) ? meta.rules : [];
  if (typeof name !== 'string' || !name.trim()) bad.push('meta.name is empty');
  else if (name.length > 24) notes.push(`name has ${name.length} characters (≤ 24 fits the lobby card)`);
  if (typeof tagline !== 'string' || !tagline.trim()) bad.push('meta.tagline is empty');
  else {
    if (tagline.length > 90) notes.push(`tagline has ${tagline.length} characters (one sentence, ≤ 90)`);
    if (!VI_RE.test(tagline)) notes.push('tagline has no Vietnamese diacritics');
    if (EN_RE.test(tagline)) notes.push(`tagline looks English: '${tagline}'`);
  }
  const all = [name, tagline, ...rules].filter((x) => typeof x === 'string').join(' ');
  if (!VI_RE.test(all)) bad.push('name/tagline/rules contain no Vietnamese text (players see Vietnamese only)');
  for (const r of rules) if (typeof r === 'string' && EN_RE.test(r) && !VI_RE.test(r)) notes.push(`rule looks English: '${r.slice(0, 60)}'`);
  const labels: string[] = (Array.isArray(meta.configFields) ? meta.configFields : []).flatMap((f: any) => [f?.label, f?.help, ...(f?.options ?? []).map((o: any) => o?.label)]).filter((x: unknown) => typeof x === 'string');
  if (labels.length && !VI_RE.test(labels.join(' '))) bad.push('configFields labels contain no Vietnamese text (the admin form is Vietnamese)');
  for (const f of Array.isArray(meta.configFields) ? meta.configFields : []) {
    if (typeof f?.label === 'string' && EN_RE.test(f.label) && !VI_RE.test(f.label)) notes.push(`field '${f.key}' label looks English: '${f.label}'`);
  }
  if (bad.length) R.add('meta.copy', 'fail', `${bad.length} copy problem(s)`, [...bad, ...notes]);
  else R.add('meta.copy', notes.length ? 'warn' : 'pass', notes.length ? 'Vietnamese copy present, with notes' : `'${name}': ${tagline}`, notes);
}

async function checkConfigFields(engine: any, meta: any, R: Rules) {
  const {z} = await loadZod();
  const fields: any[] = Array.isArray(meta.configFields) ? meta.configFields : [];
  let js: any;
  try {
    js = z.toJSONSchema(engine.configSchema, {io: 'input', unrepresentable: 'any'});
  } catch (e) {
    return R.add('meta.config-fields', 'warn', `configSchema cannot be described as JSON Schema (${errMsg(e)}); fields not checked`);
  }
  const props: Record<string, any> = js?.properties;
  if (!props) return R.add('meta.config-fields', 'warn', 'configSchema is not a plain object schema; fields not checked');
  const bad: string[] = [];
  const notes: string[] = [];
  const keys = new Set<string>();
  for (const f of fields) {
    const k = f?.key;
    if (typeof k !== 'string') {
      bad.push(`field without key: ${JSON.stringify(f).slice(0, 60)}`);
      continue;
    }
    if (keys.has(k)) bad.push(`duplicate field '${k}'`);
    keys.add(k);
    if (typeof f.label !== 'string' || !f.label.trim()) bad.push(`'${k}': empty label`);
    const s = unwrapNullable(props[k]);
    if (!s) {
      bad.push(`'${k}' is not a configSchema key`);
      continue;
    }
    const type = s.type ?? (Array.isArray(s.enum) ? 'string' : undefined);
    if (!type && !Array.isArray(s.enum)) {
      notes.push(`'${k}': the schema (preprocess/union/custom) cannot be described, kind ${f.kind} not verified`);
      continue;
    }
    switch (f.kind) {
      case 'int': {
        if (type !== 'integer') bad.push(`'${k}': kind int but the schema type is ${type ?? 'complex'}${type === 'number' ? ' (add .int())' : ''}`);
        const smin = Number.isFinite(s.minimum) ? s.minimum : Number.isFinite(s.exclusiveMinimum) ? s.exclusiveMinimum + 1 : -Infinity;
        const smax = Number.isFinite(s.maximum) ? s.maximum : Number.isFinite(s.exclusiveMaximum) ? s.exclusiveMaximum - 1 : Infinity;
        if (!(f.min < f.max)) bad.push(`'${k}': min ${f.min} must be < max ${f.max}`);
        if (f.min < smin) bad.push(`'${k}': form min ${f.min} < schema min ${smin} (the form offers values the server rejects)`);
        if (f.max > smax) bad.push(`'${k}': form max ${f.max} > schema max ${smax}`);
        if (f.min > smin || f.max < smax) notes.push(`'${k}': form range ${f.min}..${f.max} is narrower than the schema ${smin}..${smax}`);
        break;
      }
      case 'bool':
        if (type !== 'boolean') bad.push(`'${k}': kind bool but the schema type is ${type ?? 'complex'}`);
        break;
      case 'enum': {
        const values: unknown[] = s.enum ?? [];
        if (!values.length && (type === 'integer' || type === 'number')) {
          // numeric choices (the admin form submits strings; the schema converts them, e.g. z.preprocess(Number, …))
          for (const opt of f.options ?? []) {
            const n = Number(opt?.value);
            const lo = Number.isFinite(s.minimum) ? s.minimum : -Infinity, hi = Number.isFinite(s.maximum) ? s.maximum : Infinity;
            if (!Number.isFinite(n) || n < lo || n > hi) bad.push(`'${k}': option '${opt?.value}' is outside the schema range ${lo}..${hi}`);
          }
          notes.push(`'${k}': numeric enum: options are not checked against refinements (e.g. powers of two)`);
          break;
        }
        if (!values.length) bad.push(`'${k}': kind enum but the schema is not an enum`);
        const opts: unknown[] = (f.options ?? []).map((x: any) => x?.value);
        if (!opts.length) bad.push(`'${k}': enum field without options`);
        for (const v of opts) if (values.length && !values.includes(v)) bad.push(`'${k}': option '${v}' is not in the schema enum`);
        for (const v of values) if (!opts.includes(v)) notes.push(`'${k}': schema value '${v}' has no option in the form`);
        break;
      }
      case 'text':
        if (type !== 'string') bad.push(`'${k}': kind text but the schema type is ${type ?? 'complex'}`);
        else if (Number.isFinite(s.maxLength) && f.maxLength > s.maxLength) bad.push(`'${k}': form maxLength ${f.maxLength} > schema ${s.maxLength}`);
        break;
      case 'image':
      case 'stock-image':
        if (type !== 'string' && type !== 'integer') bad.push(`'${k}': kind ${f.kind} needs a string (R2 key) or integer (stock id) schema`);
        break;
      default:
        bad.push(`'${k}': unknown kind '${f.kind}'`);
    }
  }
  for (const k of Object.keys(props)) if (!keys.has(k)) notes.push(`schema key '${k}' has no form field (admins cannot set it)`);
  if (bad.length) R.add('meta.config-fields', 'fail', `${bad.length} field/schema mismatch(es)`, [...bad, ...notes]);
  else R.add('meta.config-fields', notes.length ? 'warn' : 'pass', notes.length ? `${fields.length} fields match the schema, with notes` : `${fields.length} fields match configSchema keys, kinds and bounds`, notes);
}

// ================================================================== sandboxed child

async function runRuntimeInChild(entry: string, mirror: Mirror, payload: RuntimeOpts, timeoutSec: number): Promise<{rules: RuleResult[]; metrics: Record<string, unknown>}> {
  const zodDir = realpathSync(join(REPO, 'node_modules/zod'));
  const zodUrl = pathToFileURL(realpathSync(fileURLToPath(import.meta.resolve('zod')))).href;
  const args = [
    '--permission',
    `--allow-fs-read=${SCRIPT}`,
    `--allow-fs-read=${realpathSync(SCRIPT)}`,
    `--allow-fs-read=${mirror.root}`,
    `--allow-fs-read=${zodDir}`,
    '--disallow-code-generation-from-strings',
    '--max-old-space-size=2048',
    SCRIPT,
    '--runtime-child',
  ];
  return await new Promise((resolveP) => {
    const child = spawn(process.execPath, args, {
      env: {PATH: process.env.PATH ?? '', GC_PAYLOAD: JSON.stringify({entry, zodUrl, ...payload})},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    type Out = {rules: RuleResult[]; metrics: Record<string, unknown>};
    let result: Out | null = null;
    let stderr = '';
    child.stderr!.on('data', (b) => (stderr = (stderr + String(b)).slice(-4000)));
    child.stdout!.on('data', () => {}); // engine console output is ignored
    child.on('message', (msg) => {
      if (!result) result = msg as unknown as Out;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSec * 1000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (result) return resolveP(result);
      const why = signal === 'SIGKILL' ? `timed out after ${timeoutSec} s (infinite loop or far over budget)` : `exited with code ${code}`;
      resolveP({rules: [{id: 'runtime', status: 'fail', message: `runtime checks ${why}`, details: stderr.split('\n').filter(Boolean).slice(-12)}], metrics: {}});
    });
  });
}

async function childMain() {
  const payload = JSON.parse(process.env.GC_PAYLOAD ?? '{}') as RuntimeOpts & {entry: string; zodUrl?: string};
  ZOD_URL = payload.zodUrl ?? null;
  let out: {rules: RuleResult[]; metrics: Record<string, unknown>};
  try {
    const mod = (await import(pathToFileURL(payload.entry).href)) as Loaded;
    out = await runtimeChecks(mod, payload);
    out.rules.push({id: 'runtime', status: 'pass', message: 'runtime checks completed in the sandbox'});
  } catch (e) {
    const denied = (e as {code?: string; resource?: string}).code === 'ERR_ACCESS_DENIED' ? ` (sandbox denied read of ${(e as {resource?: string}).resource ?? '?'})` : '';
    out = {rules: [{id: 'runtime', status: 'fail', message: `loading the engine failed: ${errMsg(e)}${denied}`}], metrics: {}};
  }
  process.send!(out, () => process.exit(0));
}

// ================================================================== main check

export async function runCheck(dirArg: string, opts: CheckOptions): Promise<CheckReport> {
  const t0 = performance.now();
  const R = new Rules();
  const metrics: Record<string, unknown> = {};
  const dir = resolve(dirArg);
  const finish = (id: string): CheckReport => {
    const summary: Record<Status, number> = {pass: 0, fail: 0, warn: 0, skip: 0};
    for (const r of R.list) summary[r.status]++;
    return {
      tool: 'game-check',
      validatorVersion: VALIDATOR_VERSION,
      sdkVersion: SDK_VERSION,
      path: dir,
      id,
      ok: summary.fail === 0,
      strict: opts.strict,
      quick: opts.quick,
      durationMs: Math.round(performance.now() - t0),
      summary,
      rules: R.list,
      metrics,
    };
  };
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    R.add('structure.files', 'fail', `not a directory: ${dir}`);
    return finish(basename(dir));
  }

  // ---------------------------------------------------------------- structure
  const {files, links} = listFiles(dir);
  const fileSet = new Set(files);
  const missing = REQUIRED_FILES.filter((f) => !fileSet.has(f));
  const extra = files.filter((f) => !REQUIRED_FILES.includes(f) && !OPTIONAL_FILES.includes(f) && !f.startsWith('assets/'));
  const structBad = [
    ...missing.map((f) => `missing ${f}`),
    ...extra.map((f) => `${f} is not allowed (only ${REQUIRED_FILES.join(', ')}, game.json and assets/)`),
    ...links.map((f) => `${f} is a symlink`),
  ];
  R.findings('structure.files', structBad, `${REQUIRED_FILES.length} required files, nothing extra`, 'file problem(s)');
  const assets = files.filter((f) => f.startsWith('assets/'));
  {
    const bad: string[] = [];
    let total = 0;
    for (const a of assets) {
      const size = statSync(join(dir, a)).size;
      total += size;
      if (!ASSET_EXT.has(extname(a).toLowerCase())) bad.push(`${a}: type not allowed (${[...ASSET_EXT].join(' ')})`);
      if (size > BUDGETS.assetFileKB * 1024) bad.push(`${a}: ${(size / 1024).toFixed(0)} KB > ${BUDGETS.assetFileKB} KB`);
      if (extname(a).toLowerCase() === '.svg' && /<script|on\w+\s*=|href\s*=\s*["']https?:/i.test(readFileSync(join(dir, a), 'utf8'))) bad.push(`${a}: SVG with script, event handler or external link`);
    }
    if (total > BUDGETS.assetsTotalKB * 1024) bad.push(`assets total ${(total / 1024).toFixed(0)} KB > ${BUDGETS.assetsTotalKB} KB`);
    if (!assets.length) R.add('structure.assets', 'pass', 'no assets');
    else R.findings('structure.assets', bad, `${assets.length} asset file(s), ${(total / 1024).toFixed(1)} KB`, 'asset problem(s)');
  }

  // ---------------------------------------------------------------- parse
  const v = await vite();
  const parsed = new Map<string, Parsed>();
  const parseErrors: string[] = [];
  for (const f of files) {
    if (!/\.(ts|tsx)$/.test(f) || /\.(test|testutil|d)\.tsx?$/.test(f)) continue;
    try {
      parsed.set(f, parseFile(v, join(dir, f), f));
    } catch (e) {
      parseErrors.push(errMsg(e));
    }
  }
  if (parseErrors.length) R.add('typecheck', 'fail', 'syntax errors', parseErrors);

  const inSrcGames = dirname(dir) === resolve(REPO, 'src/games');
  const folder = basename(dir);
  const id = opts.expectId ?? staticId(parsed.get('meta.ts')) ?? staticId(parsed.get('engine.ts')) ?? folder;
  const legacy = LEGACY_IDS.includes(id) && inSrcGames;
  {
    const bad: string[] = [];
    if (!legacy) {
      if (!ID_RE.test(id)) bad.push(`'${id}' is not '<namespace>--<game>' kebab-case (e.g. 'acme--river-cross')`);
      if (id.length > ID_MAX) bad.push(`'${id}' is longer than ${ID_MAX} characters`);
    }
    if (inSrcGames && folder !== id) bad.push(`folder '${folder}' must equal the id '${id}' inside src/games`);
    if (bad.length) R.add('structure.id', 'fail', bad[0]!, bad.slice(1));
    else {
      const where = !inSrcGames && folder !== id ? ` (folder '${folder}': game:import installs it as src/games/${id})` : '';
      R.add('structure.id', 'pass', legacy ? `'${id}' (built-in game: namespace waived)` : `'${id}'${where}`);
    }
  }

  if (fileSet.has('game.json')) {
    const gj = checkGameJson(dir, id, fileSet);
    if (gj.bad.length) R.add('structure.game-json', 'fail', `${gj.bad.length} game.json problem(s)`, [...gj.bad, ...gj.notes]);
    else R.add('structure.game-json', gj.notes.length ? 'warn' : 'pass', 'game.json is complete', gj.notes);
  } else R.add('structure.game-json', 'pass', 'no game.json (only the workshop requires it)');

  // engine vs view groups by import reachability
  const reach = (starts: string[]) => {
    const seen = new Set<string>();
    const stack = starts.filter((s) => parsed.has(s));
    while (stack.length) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const im of importsOf(parsed.get(f)!)) {
        const r = resolveLocal(f, im.source, fileSet);
        if (r && parsed.has(r) && !seen.has(r)) stack.push(r);
      }
    }
    return seen;
  };
  const engineGroup = reach(['engine.ts', 'meta.ts']);
  const viewGroup = new Set([...reach(['View.tsx'])].filter((f) => !engineGroup.has(f)));
  // files reachable from neither entry are not shipped: structure.files reports them, static rules ignore them
  metrics.files = {engine: [...engineGroup], view: [...viewGroup]};

  if (parsed.has('index.ts')) R.findings('structure.index', checkIndex(parsed.get('index.ts')!), 'default export {engine, meta, View}', 'index.ts problem(s)');
  else R.add('structure.index', 'fail', 'index.ts is missing');

  const engineFiles = [...engineGroup].map((f) => parsed.get(f)!).filter(Boolean);
  const {purity, locale} = checkPurity(engineFiles);
  if (purity.length) R.add('engine.purity', 'fail', `${purity.length} impure reference(s) in engine code`, [...purity, ...locale]);
  else R.add('engine.purity', locale.length ? 'warn' : 'pass', locale.length ? 'pure, but locale-dependent calls can differ between browser and Worker' : `${engineFiles.map((p) => p.file).join(', ')} are pure`, locale);
  R.findings('engine.imports', checkEngineImports(engineFiles, fileSet), 'engine imports are on the allowlist', 'import(s) outside the allowlist');

  const viewFiles = [...viewGroup].map((f) => parsed.get(f)!).filter(Boolean);
  if (!viewFiles.length) R.add('view.imports', 'fail', 'View.tsx is missing or empty');
  else {
    const vr = checkView(viewFiles, astryxVarSet(), fileSet);
    metrics.astryxComponents = [...vr.astryx].sort();
    R.findings('view.imports', vr.imports, `imports OK (Astryx: ${[...vr.astryx].sort().join(', ') || 'none'})`, 'disallowed import(s)');
    R.add('view.board-frame', vr.boardFrameImported && vr.boardFrameUsed ? 'pass' : 'fail', vr.boardFrameImported && vr.boardFrameUsed ? 'board inside <BoardFrame>' : 'BoardFrame from ../_kit/BoardFrame is not used: the heatmap and spectator cursor need it');
    R.findings('view.elements', vr.elements, 'only SVG/canvas elements; chrome via Astryx', 'raw HTML element(s)');
    R.findings('view.tokens', vr.tokens, 'no raw colours or px literals', 'raw value(s)');
    R.findings('view.token-names', vr.tokenNames, 'every var(--…) is an Astryx token or --pa-*', 'unknown token(s)');
    R.findings('view.no-global-css', vr.globalCss, 'no global CSS', 'global CSS source(s)');
    R.findings('view.no-network', vr.network, 'no network access', 'network use(s)');
    R.findings('view.no-storage', vr.storage, 'no browser storage', 'storage use(s)');
    R.findings('view.motion', vr.motion, vr.motionUsed ? 'transform/opacity motion with tokens and a reduced-motion fallback' : 'no animation', 'motion problem(s)');
    if (vr.pointerBad.length) R.add('view.pointer', 'fail', `${vr.pointerBad.length} mouse/touch-only handler(s)`, vr.pointerBad);
    else R.add('view.pointer', vr.inputHandlers || vr.keyboard ? 'pass' : 'warn', vr.inputHandlers ? 'pointer/click handlers only' : 'no pointer or click handler found');
    R.add('view.read-only', vr.readOnly ? 'pass' : 'fail', vr.readOnly ? 'readOnly is honoured' : 'the View never reads `readOnly`: spectators could send moves');
    R.add('view.keyboard', vr.keyboard ? 'pass' : 'warn', vr.keyboard ? 'keyboard handlers present' : 'no keyboard support (onKeyDown/tabIndex): add it where natural');
  }

  // ---------------------------------------------------------------- mirror-based steps
  const canBuild = missing.filter((f) => f !== 'DIFFICULTY.md' && f !== 'engine.test.ts').length === 0 && !parseErrors.length;
  let mirror: Mirror | null = null;
  try {
    if (canBuild) mirror = buildMirror(dir, id);
    if (!mirror) R.add('typecheck', 'skip', 'module incomplete: typecheck, bundle and runtime checks skipped');
    if (mirror && opts.typecheck) {
      const tc = runTypecheck(mirror, id);
      R.add('typecheck', tc.status, tc.message, tc.details);
    } else if (mirror) R.add('typecheck', 'skip', '--no-typecheck');

    if (mirror && opts.bundle) {
      try {
        const view = await bundleSize(mirror, join(mirror.modDir, 'index.ts'));
        const eng = await bundleSize(mirror, join(mirror.modDir, 'engine.ts'));
        metrics.bundle = {viewGzBytes: view.gz, viewRawBytes: view.raw, engineGzBytes: eng.gz, engineRawBytes: eng.raw, externals: view.imports};
        const vk = view.gz / 1024, ek = eng.gz / 1024;
        R.add('bundle.view', vk <= BUDGETS.viewChunkGzKB ? 'pass' : 'fail', `client chunk ${vk.toFixed(1)} KB gz (${(view.raw / 1024).toFixed(1)} KB min), budget ${BUDGETS.viewChunkGzKB} KB; shared deps excluded`);
        R.add('bundle.engine', ek <= BUDGETS.engineGzKB ? 'pass' : 'fail', `engine ${ek.toFixed(1)} KB gz, budget ${BUDGETS.engineGzKB} KB`);
      } catch (e) {
        R.add('bundle.view', 'fail', `vite build failed: ${errMsg(e)}`);
      }
    } else if (mirror) R.add('bundle.view', 'skip', '--no-bundle');

    if (mirror && opts.runtime) {
      let entry: string | null = null;
      try {
        entry = await buildRuntimeBundle(mirror);
      } catch (e) {
        R.add('runtime', 'fail', `engine/meta bundle failed: ${errMsg(e)}`);
      }
      if (entry) {
        const payload: RuntimeOpts = {strict: opts.strict, quick: opts.quick, seeds: opts.seeds, expectedId: id};
        const res = opts.sandbox
          ? await runRuntimeInChild(entry, mirror, payload, opts.timeoutSec)
          : await (async () => {
              const mod = (await import(pathToFileURL(entry!).href)) as Loaded;
              const out = await runtimeChecks(mod, payload);
              out.rules.push({id: 'runtime', status: 'pass', message: 'runtime checks completed (no sandbox)'});
              return out;
            })();
        R.list.push(...res.rules);
        Object.assign(metrics, res.metrics);
      }
    } else if (mirror) R.add('runtime', 'skip', '--no-runtime');

    if (mirror && opts.tests && fileSet.has('engine.test.ts')) {
      const t = runModuleTests(mirror);
      R.add('tests.module', t.status, t.message, t.details);
    } else R.add('tests.module', 'skip', opts.tests ? 'no engine.test.ts' : '--no-tests');
  } finally {
    if (mirror) rmSync(mirror.root, {recursive: true, force: true});
  }
  return finish(id);
}

// ================================================================== output

const ICON: Record<Status, string> = {pass: 'PASS', fail: 'FAIL', warn: 'WARN', skip: 'SKIP'};

export function formatReport(r: CheckReport): string {
  const lines: string[] = [];
  lines.push(`game-check v${r.validatorVersion}  ${r.id}  (${r.path})${r.strict ? '  [strict]' : ''}${r.quick ? '  [quick]' : ''}`);
  const w = Math.max(...r.rules.map((x) => x.id.length));
  for (const x of r.rules) {
    lines.push(`  ${ICON[x.status]}  ${x.id.padEnd(w)}  ${x.message}`);
    if (x.status !== 'pass') for (const d of x.details ?? []) lines.push(`        ${' '.repeat(w)}  · ${d}`);
  }
  lines.push(`  ${r.summary.pass} pass · ${r.summary.fail} fail · ${r.summary.warn} warn · ${r.summary.skip} skip   ${(r.durationMs / 1000).toFixed(1)} s   RESULT: ${r.ok ? 'PASS' : 'FAIL'}`);
  return lines.join('\n');
}

async function main() {
  if (process.argv.includes('--runtime-child')) return childMain();
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(errMsg(e));
    process.exit(2);
  }
  if (!parsed.dir) {
    console.error('usage: node scripts/game-check.ts <module-dir> [--json] [--strict] [--quick] [--seeds N] [--no-typecheck] [--no-bundle] [--no-runtime] [--no-tests] [--no-sandbox] [--timeout-sec N]');
    process.exit(2);
  }
  try {
    const report = await runCheck(parsed.dir, parsed.opts);
    process.stdout.write(parsed.opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } catch (e) {
    console.error(`game-check crashed: ${e instanceof Error ? e.stack : String(e)}`);
    process.exit(2);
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
if (isMain()) void main();
