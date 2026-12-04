// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {afterAll, describe, expect, it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {jsonProblem, parseArgs, runCheck, type CheckOptions, type CheckReport, type Status} from './game-check';

/**
 * The validator against the SDK template (must pass out of the box) and against broken copies of it (each must fail
 * the rule it breaks). Quick mode, no module tests (vitest inside vitest), sandbox on.
 */
const TEMPLATE = resolve(__dirname, '../sdk/template');
const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) rmSync(d, {recursive: true, force: true});
});

const opts = (over: Partial<CheckOptions> = {}): CheckOptions => ({...parseArgs(['x', '--quick', '--no-tests']).opts, ...over});

/** copy the template and apply text patches; every pattern must match (a silent no-op would hide a broken test) */
function broken(patches: Record<string, [string | RegExp, string][]>): string {
  const root = mkdtempSync(join(tmpdir(), 'gc-test-'));
  tmpRoots.push(root);
  const dir = join(root, 'example--home-tiles');
  cpSync(TEMPLATE, dir, {recursive: true});
  for (const [file, list] of Object.entries(patches)) {
    let src = readFileSync(join(dir, file), 'utf8');
    for (const [from, to] of list) {
      const next = src.replace(from, to);
      if (next === src) throw new Error(`patch did not match in ${file}: ${String(from)}`);
      src = next;
    }
    writeFileSync(join(dir, file), src);
  }
  return dir;
}

const status = (r: CheckReport, id: string): Status | undefined => r.rules.find((x) => x.id === id)?.status;
const details = (r: CheckReport, id: string) => (r.rules.find((x) => x.id === id)?.details ?? []).join('\n');

describe('game-check', () => {
  it('the SDK template passes out of the box', async () => {
    const r = await runCheck(TEMPLATE, opts());
    const failed = r.rules.filter((x) => x.status === 'fail' || x.status === 'warn');
    expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.id).toBe('example--home-tiles');
  });

  it('flags impure engine code, raw View values and bad meta copy', async () => {
    const dir = broken({
      'engine.ts': [["const cycles = rng.int(", 'const cycles = Math.random() > 2 ? 1 : rng.int(']],
      'View.tsx': [
        ["fill: 'var(--color-background-card)'", "fill: '#ffffff'"],
        ['<style>{CSS}</style>', '<style>{CSS}</style><foreignObject><div onMouseDown={() => {}} /></foreignObject>'],
        ['var(--duration-fast)', '120ms'],
      ],
      'meta.ts': [[/rules: \[[\s\S]*?\],\n  configFields/, "rules: ['Chạm hai ô để đổi chỗ.', 'Thắng khi xong.'],\n  configFields"]],
    });
    const r = await runCheck(dir, opts({typecheck: false, bundle: false}));
    expect(r.ok).toBe(false);
    expect(status(r, 'engine.purity')).toBe('fail');
    expect(details(r, 'engine.purity')).toMatch(/Math\.random/);
    expect(status(r, 'view.tokens')).toBe('fail');
    expect(details(r, 'view.tokens')).toMatch(/#ffffff/);
    expect(status(r, 'view.elements')).toBe('fail');
    expect(status(r, 'view.pointer')).toBe('fail');
    expect(status(r, 'view.motion')).toBe('fail');
    expect(status(r, 'meta.rules')).toBe('fail');
  });

  it('flags mutation, throwing apply, schema/field mismatch and a namespace-less id', async () => {
    const dir = broken({
      'engine.ts': [
        ['const n = state.tiles.length;\n    if (move.a', 'if (move.b > move.a + 20) throw new Error("boom");\n    const n = state.tiles.length;\n    if (move.a'],
        ['const tiles = state.tiles.slice();\n    [tiles[move.a]', 'const tiles = state.tiles;\n    [tiles[move.a]'],
        ["rowColours: z.boolean(),\n  })", "rowColours: z.boolean(),\n    extra: z.number().int().min(0).max(3).optional(),\n  })"],
      ],
      'meta.ts': [["{key: 'rows', label: 'Số hàng', kind: 'int', min: MIN_SIDE, max: MAX_SIDE}", "{key: 'rows', label: 'Số hàng', kind: 'int', min: 1, max: MAX_SIDE}"]],
    });
    const r = await runCheck(dir, opts({typecheck: false, bundle: false}));
    expect(status(r, 'behaviour.no-mutation')).toBe('fail');
    expect(status(r, 'meta.config-fields')).toBe('fail');
    expect(details(r, 'meta.config-fields')).toMatch(/form min 1 < schema min 3/);
    expect(details(r, 'meta.config-fields')).toMatch(/'extra' has no form field/);
    expect(status(r, 'behaviour.illegal-moves')).toBe('fail');
    expect(details(r, 'behaviour.illegal-moves')).toMatch(/boom/);
  });

  it('flags a type error, a forbidden import and a broken dial', async () => {
    const dir = broken({
      'engine.ts': [
        ["import {z} from 'zod';", "import {z} from 'zod';\nimport {readFileSync} from 'node:fs';\nexport const bad: number = 'x';"],
        ["return {rows: side, cols: side, swaps, order: L >= SNAKE_FROM", "return {rows: side, cols: side, swaps: L > 140 ? 1 : swaps, order: L >= SNAKE_FROM"],
      ],
    });
    const r = await runCheck(dir, opts({bundle: false}));
    expect(status(r, 'typecheck')).toBe('fail');
    expect(details(r, 'typecheck')).toMatch(/engine\.ts\(\d+,\d+\): error TS2322/);
    expect(status(r, 'engine.imports')).toBe('fail');
    expect(details(r, 'engine.imports')).toMatch(/node:fs/);
    expect(status(r, 'dial.monotone')).toBe('fail');
  });

  it('the sandbox kills a hanging generator', async () => {
    const dir = broken({'engine.ts': [['const n = rows * cols;\n    const k', 'const n = rows * cols;\n    for (;;) {}\n    const k']]});
    const r = await runCheck(dir, opts({typecheck: false, bundle: false, timeoutSec: 10}));
    expect(status(r, 'runtime')).toBe('fail');
    expect(r.rules.find((x) => x.id === 'runtime')!.message).toMatch(/timed out/);
  });

  it('works from a checkout whose node_modules is a symlink (git worktree)', () => {
    // fake checkout: the validator, the platform code it mirrors, the template, and node_modules as a SYMLINK
    const root = mkdtempSync(join(tmpdir(), 'gc-wt-'));
    tmpRoots.push(root);
    const repo = resolve(__dirname, '..');
    for (const p of ['scripts/game-check.ts', 'src/shared', 'src/games/_kit', 'tsconfig.json', 'sdk/template']) cpSync(join(repo, p), join(root, p), {recursive: true});
    symlinkSync(realpathSync(join(repo, 'node_modules')), join(root, 'node_modules'), 'dir');
    const res = spawnSync(process.execPath, [join(root, 'scripts/game-check.ts'), join(root, 'sdk/template'), '--quick', '--no-tests', '--json'], {encoding: 'utf8', timeout: 300_000});
    const report = JSON.parse(res.stdout) as CheckReport;
    const bad = report.rules.filter((x) => x.status === 'fail');
    expect(bad, JSON.stringify(bad, null, 2)).toEqual([]);
    expect(status(report, 'runtime')).toBe('pass');
    expect(status(report, 'meta.config-fields')).toBe('pass');
  });

  it('jsonProblem spots non-JSON values', () => {
    expect(jsonProblem({a: [1, 'x', null, {b: true}]})).toBeNull();
    expect(jsonProblem({a: NaN})).toMatch(/NaN/);
    expect(jsonProblem({a: new Map()})).toMatch(/Map/);
    expect(jsonProblem([undefined])).toMatch(/undefined/);
  });
});
