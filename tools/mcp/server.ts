#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0
/**
 * Puzzle Arena SDK MCP server: dev tooling for designers (and their AI agents) building game modules.
 * stdio transport, official @modelcontextprotocol/sdk. No network, no runtime loading into the platform: every tool
 * wraps a repo script (scripts/game-*.ts) or reads repo files.
 *
 *   node tools/mcp/server.ts            (Node ≥ 22.18 runs TypeScript directly)
 *
 * Env: PUZZLE_ARENA_REPO = repo root (default: two levels up from this file).
 *
 * Tools: get_contract, get_design_tokens, scaffold_game, validate_game, preview_game, package_game.
 */
import {spawn} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, realpathSync, statSync} from 'node:fs';
import {dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(process.env.PUZZLE_ARENA_REPO ?? join(HERE, '..', '..'));
const ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

type ToolResult = {content: {type: 'text'; text: string}[]; isError?: boolean};
const text = (t: string, isError = false): ToolResult => ({content: [{type: 'text', text: t}], ...(isError ? {isError} : {})});

const repoPath = (p: string) => (isAbsolute(p) ? p : resolve(REPO, p));
const readRepo = (p: string) => readFileSync(join(REPO, p), 'utf8');

/** run a repo script with the current Node; resolves with exit code + output (never rejects) */
function runScript(script: string, args: string[], timeoutMs = 20 * 60_000): Promise<{code: number | null; stdout: string; stderr: string}> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(REPO, script), ...args], {cwd: REPO, stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '', stderr = '';
    child.stdout.on('data', (b) => (stdout += String(b)));
    child.stderr.on('data', (b) => (stderr += String(b)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      done({code, stdout, stderr});
    });
  });
}

/** the `id: '…'` of a module's meta.ts (or engine.ts), without running it */
function moduleId(dir: string): string | null {
  for (const f of ['meta.ts', 'engine.ts']) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const m = /\bid:\s*'([a-z0-9-]+)'/.exec(readFileSync(p, 'utf8'));
    if (m) return m[1]!;
  }
  return null;
}

// ------------------------------------------------------------------ tool implementations (exported for tests)

export function getContract(): ToolResult {
  const parts = [
    '# Puzzle Arena game SDK: contract and rules',
    'Source of truth: src/shared/game-contract.ts (below), docs/GAME-SDK.md (below; §3.3 = secret mode), docs/DIFFICULTY.md.',
    'Example module that passes every validator rule: sdk/template/.',
    '',
    '## docs/GAME-SDK.md',
    readRepo('docs/GAME-SDK.md'),
    '',
    '## src/shared/game-contract.ts',
    '```ts',
    readRepo('src/shared/game-contract.ts'),
    '```',
    '',
    '## src/shared/difficulty.ts (dial scale: PRESET_LEVEL, tiers, planTimeLimit)',
    '```ts',
    readRepo('src/shared/difficulty.ts'),
    '```',
  ];
  if (existsSync(join(REPO, 'docs/DIFFICULTY.md'))) parts.push('', '## docs/DIFFICULTY.md', readRepo('docs/DIFFICULTY.md'));
  return text(parts.join('\n'));
}

export function designTokens() {
  const css = readFileSync(join(REPO, 'node_modules/@astryxdesign/core/dist/astryx.css'), 'utf8');
  const all = [...new Set([...css.matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)].map((m) => m[1]!))].sort();
  const pick = (re: RegExp) => all.filter((v) => re.test(v));
  const palette = readRepo('src/games/_kit/palette.ts');
  const colors = [...palette.matchAll(/'(var\(--[a-z0-9-]+\))'/g)].map((m) => m[1]!);
  const symbolsLine = /PIECE_SYMBOLS\s*=\s*\[([^\]]*)\]/.exec(palette)?.[1] ?? '';
  const symbols = [...symbolsLine.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  return {
    usage: [
      'Boards: SVG inside <BoardFrame aspect={w/h}> (../_kit/BoardFrame); chrome: Astryx components (@astryxdesign/core/<Name>).',
      'Colours: tokens only (no #hex, rgb(), named colours). Pieces: colorAt(i) / PIECE_COLORS paired with PIECE_SYMBOLS[i].',
      'No px literals: spacing/radius tokens or component props (gap={3}); SVG user units inside the board.',
      'Motion: transform/opacity only, var(--duration-*) + var(--ease-*), and a @media (prefers-reduced-motion:reduce) fallback.',
      '--pa-* variables are set by the platform (board height budget, column cap); do not define your own globals.',
    ],
    palette: {import: "import {PIECE_COLORS, PIECE_SYMBOLS, colorAt} from '../_kit/palette';", colors, symbols},
    tokens: {
      text: pick(/^--color-text-/),
      background: pick(/^--color-background-/),
      onColor: pick(/^--color-on-/),
      state: pick(/^--color-(accent|success|warning|error|info)(-|$)/),
      border: pick(/^--color-border/),
      dataCategorical: pick(/^--color-data-categorical-/),
      dataRamps: pick(/^--color-data-[a-z]+-\d$/),
      dataNeutral: pick(/^--color-data-neutral/),
      spacing: pick(/^--spacing-/),
      radius: pick(/^--radius-/),
      duration: pick(/^--duration-/),
      ease: pick(/^--ease-/),
      focus: pick(/^--focus-/),
      typography: pick(/^--(font-weight-|text-(body|supporting|label)-)/),
      shadow: pick(/^--shadow-/),
      platform: ['--pa-board-max-h', '--pa-board-cap'],
    },
    allTokenCount: all.length,
    componentsHint: 'Light chrome components used by games: Text, VStack, HStack, Badge, Button. Read props with `npx astryx component <Name>`.',
  };
}

export async function scaffoldGame(id: string, name: string, out?: string): Promise<ToolResult> {
  if (!ID_RE.test(id)) return text(`id '${id}' must be '<namespace>--<game>' kebab-case (e.g. acme--river-cross)`, true);
  const args = [id, '--name', name, ...(out ? ['--out', repoPath(out)] : [])];
  const r = await runScript('scripts/game-new.ts', args, 60_000);
  return text((r.stdout + r.stderr).trim(), r.code !== 0);
}

export async function validateGame(path: string, opts: {quick?: boolean; strict?: boolean; tests?: boolean}): Promise<ToolResult & {report?: unknown}> {
  const dir = repoPath(path);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return text(`not a directory: ${dir}`, true);
  const args = [dir, '--json'];
  if (opts.quick) args.push('--quick');
  if (opts.strict) args.push('--strict');
  if (opts.tests === false) args.push('--no-tests');
  const r = await runScript('scripts/game-check.ts', args);
  let report: {ok: boolean; id: string; summary: Record<string, number>; rules: {id: string; status: string; message: string; details?: string[]}[]};
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return text(`game-check crashed (exit ${r.code}):\n${(r.stderr || r.stdout).slice(-2000)}`, true);
  }
  const lines = [
    `game-check ${report.id}: ${report.ok ? 'PASS' : 'FAIL'} · ${report.summary.pass} pass · ${report.summary.fail} fail · ${report.summary.warn} warn · ${report.summary.skip} skip`,
    ...report.rules
      .filter((x) => x.status === 'fail' || x.status === 'warn')
      .flatMap((x) => [`${x.status.toUpperCase()} ${x.id}: ${x.message}`, ...(x.details ?? []).slice(0, 8).map((d) => `  · ${d}`)]),
  ];
  return {content: [{type: 'text', text: lines.join('\n')}, {type: 'text', text: JSON.stringify(report, null, 2)}], report};
}

export function previewGame(path: string, port = 5199): ToolResult {
  const dir = repoPath(path);
  if (!existsSync(dir)) return text(`not found: ${dir}`, true);
  const id = moduleId(dir);
  if (!id) return text(`no id found in ${dir}/meta.ts`, true);
  const games = join(REPO, 'src/games');
  const inside = resolve(dirname(dir)) === games && dir.split(sep).pop() === id;
  const base = `http://localhost:${port}/dev/${id}`;
  // the open-source SDK has no platform server: its playground is sdk/playground (same /dev/<id> URLs)
  const sdkMode = !existsSync(join(REPO, 'src/worker'));
  const lines = [
    `Game '${id}'.`,
    inside
      ? `It is discovered by the playground (src/games/${id}).`
      : `The playground only discovers src/games/<id>/. Copy or move the module first:\n  cp -R ${relative(REPO, dir) || dir} src/games/${id}\n  node scripts/gen-game-ids.ts   (adds the id to GameId; if this script/file is not in place yet, add '${id}' to GAME_IDS in your checkout only)`,
    '',
    'Start the dev server (from the repo root, pick a free port; other people may run servers too):',
    sdkMode ? `  npx vite --port ${port}            (the SDK playground, sdk/playground)` : `  PA_PERSIST=/tmp/pa-state-$USER npx vite --port ${port}`,
    '',
    'Open:',
    `  ${base}                          medium preset, seed dev-seed-1`,
    `  ${base}?difficulty=easy           easy | medium | hard | expert`,
    `  ${base}?difficulty=hard&ro=1      spectator (readOnly) mirror side by side`,
    `  ${base}?phone=1                   360 px phone frame`,
    `  ${base}?seed=abc                  another seed (the puzzle seed is "<seed>/<difficulty>")`,
    ...(sdkMode
      ? [`  ${base}?level=90                  engine.fromLevel(level) instead of a preset`, '  (secret mode is not simulated in the SDK playground; validate_game runs its checks)']
      : [`  ${base}?secret=1                  force secret mode (if the engine has one)`, `  ${base}?cfg=<base64url JSON>      custom config (the admin "test this round" link uses the same format)`]),
    '',
    'Check: "Tự giải" (auto-solver replay), the smallest and largest configs, light/dark theme, keyboard, reduced motion.',
  ];
  return text(lines.join('\n'));
}

export async function packageGame(path: string, author: string, outDir?: string, force?: boolean): Promise<ToolResult> {
  const dir = repoPath(path);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return text(`not a directory: ${dir}`, true);
  if (!author.trim()) return text('author is required (e.g. "Tên <email>")', true);
  const args = [dir, '--author', author, '--out', outDir ? repoPath(outDir) : REPO, ...(force ? ['--force'] : [])];
  const r = await runScript('scripts/game-pack.ts', args);
  return text((r.stdout + r.stderr).trim(), r.code !== 0);
}

// ------------------------------------------------------------------ server

export function createServer(): McpServer {
  const server = new McpServer(
    {name: 'puzzle-arena-sdk', version: '0.1.0'},
    {
      instructions:
        'Tools to build a Puzzle Arena game module (build-time only; nothing is loaded at runtime). Flow: get_contract → ' +
        'get_design_tokens → scaffold_game → edit engine/meta/View → preview_game → validate_game until PASS → package_game. ' +
        'Paths are relative to the Puzzle Arena repo root. Player-facing text is Vietnamese.',
    },
  );

  server.registerTool(
    'get_contract',
    {
      title: 'Game contract and SDK rules',
      description: 'The game module contract (src/shared/game-contract.ts), the SDK guide (docs/GAME-SDK.md), the difficulty dial and rules.',
      inputSchema: {},
    },
    async () => getContract(),
  );

  server.registerTool(
    'get_design_tokens',
    {
      title: 'Design tokens for boards',
      description: 'Astryx tokens a board may use (colours, data ramps, spacing, radius, motion, focus), the piece palette with colour-blind symbols, and the design rules.',
      inputSchema: {},
    },
    async () => text(JSON.stringify(designTokens(), null, 2)),
  );

  server.registerTool(
    'scaffold_game',
    {
      title: 'Scaffold a new game',
      description: 'Copy sdk/template into src/games/<id> (or `out`) with the given id and Vietnamese name.',
      inputSchema: {
        id: z.string().describe("'<namespace>--<game>' kebab-case, e.g. acme--river-cross"),
        name: z.string().describe('Vietnamese display name, ≤ 24 characters, e.g. "Qua Sông"'),
        out: z.string().optional().describe('target directory (default src/games/<id>)'),
      },
    },
    async ({id, name, out}) => scaffoldGame(id, name, out),
  );

  server.registerTool(
    'validate_game',
    {
      title: 'Validate a game module',
      description: 'Run the validator (scripts/game-check.ts) and return the structured report: structure, purity, View design rules, typecheck, bundle size, behaviour, dial, perf.',
      inputSchema: {
        path: z.string().describe('module directory, e.g. src/games/acme--river-cross'),
        quick: z.boolean().optional().describe('fewer seeds/configs (fast iteration)'),
        strict: z.boolean().optional().describe('assert the real perf budgets (idle machine)'),
        tests: z.boolean().optional().describe("run the module's engine.test.ts (default true)"),
      },
    },
    async ({path, quick, strict, tests}) => {
      const r = await validateGame(path, {quick, strict, tests});
      return {content: r.content, ...(r.isError ? {isError: true} : {})};
    },
  );

  server.registerTool(
    'preview_game',
    {
      title: 'Preview in the playground',
      description: 'How to open the module in the /dev/<id> playground (dev server command, URL and query parameters).',
      inputSchema: {
        path: z.string().describe('module directory'),
        port: z.number().int().min(1024).max(65535).optional().describe('dev server port (default 5199)'),
      },
    },
    async ({path, port}) => previewGame(path, port),
  );

  server.registerTool(
    'package_game',
    {
      title: 'Package for submission',
      description: 'Quick-validate, then write <id>-v<version>.zip with manifest.json (id, version, author, sha256 hash, validator summary).',
      inputSchema: {
        path: z.string().describe('module directory'),
        author: z.string().describe('author line, e.g. "Tên <email>"'),
        outDir: z.string().optional().describe('where to write the zip (default: repo root)'),
        force: z.boolean().optional().describe('package even if the quick check fails (the manifest records it)'),
      },
    },
    async ({path, author, outDir, force}) => packageGame(path, author, outDir, force),
  );

  return server;
}

async function main() {
  if (!existsSync(join(REPO, 'src/shared/game-contract.ts'))) {
    console.error(`puzzle-arena-sdk: ${REPO} is not a Puzzle Arena checkout (set PUZZLE_ARENA_REPO)`);
    process.exit(1);
  }
  if (!existsSync(join(REPO, 'node_modules')) || !readdirSync(join(REPO, 'node_modules')).includes('vite')) {
    console.error(`puzzle-arena-sdk: run \`npm ci\` in ${REPO} first (the validator needs vite, zod, typescript)`);
  }
  await createServer().connect(new StdioServerTransport());
}

// compare real paths: /tmp → /private/tmp (macOS) or a symlinked checkout must still run main()
const isMain = () => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};
if (isMain()) void main();
