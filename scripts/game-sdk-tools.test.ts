// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {afterAll, describe, expect, it} from 'vitest';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {GAME_IDS} from '../src/shared/game-contract';
import {discoverGameIds, renderGameIds} from './gen-game-ids';
import {hashFiles, packModule, unpackModule, zipRead, zipWrite} from './game-pack';
import {importModule} from './game-import';
import {scaffold} from './game-new';

const TEMPLATE = resolve(__dirname, '../sdk/template');
const roots: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'gsdk-test-'));
  roots.push(d);
  return d;
};
afterAll(() => {
  for (const d of roots) rmSync(d, {recursive: true, force: true});
});

describe('game ids', () => {
  it('GAME_IDS lists exactly the game folders (src/games/<id>/index.ts)', () => {
    expect(new Set(discoverGameIds())).toEqual(new Set(GAME_IDS));
  });
  it('keeps the built-in order and appends new ids alphabetically', () => {
    const out = renderGameIds(['sort', 'tetris', 'acme--b', 'acme--a']);
    expect(out).toContain("export const GAME_IDS = [\n  'sort',\n  'tetris',\n  'acme--b',\n  'acme--a',\n] as const;");
  });
});

describe('zip', () => {
  it('round-trips deterministically', () => {
    const files = [{path: 'b/x.ts', data: Buffer.from('export const x = 1;\n'.repeat(50))}, {path: 'a.md', data: Buffer.from('# hi')}];
    const z1 = zipWrite(files), z2 = zipWrite([...files].reverse());
    expect(z1.equals(z2)).toBe(true);
    const back = zipRead(z1);
    expect(back.map((f) => f.path)).toEqual(['a.md', 'b/x.ts']);
    expect(back[1]!.data.toString()).toBe(files[0]!.data.toString());
  });
  it('rejects unsafe paths and corrupt data', () => {
    expect(() => zipRead(zipWrite([{path: '../evil.ts', data: Buffer.from('x')}]))).toThrow(/unsafe path/);
    expect(() => zipRead(zipWrite([{path: '/abs.ts', data: Buffer.from('x')}]))).toThrow(/unsafe path/);
    const z = zipWrite([{path: 'a.txt', data: Buffer.from('hello hello hello')}]);
    const bad = Buffer.from(z);
    const at = 32 + 'a.txt'.length - 2;
    bad[at] = bad[at]! ^ 0xff; // flip a byte of the stored/deflated body
    expect(() => zipRead(bad)).toThrow();
    expect(() => zipRead(Buffer.from('not a zip at all, definitely not'))).toThrow(/not a zip/);
  });
  it('rejects symlink entries', () => {
    const z = zipWrite([{path: 'link', data: Buffer.from('/etc/passwd')}]);
    const cd = z.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    z.writeUInt32LE((0o120777 << 16) >>> 0, cd + 38);
    expect(() => zipRead(z)).toThrow(/symlink/);
  });
});

describe('pack → import', () => {
  it('packs the template, verifies the hash on unpack, imports it once and refuses a collision', () => {
    const out = tmp();
    const {zipPath, manifest} = packModule(TEMPLATE, {author: 'SDK test', outDir: out});
    expect(manifest.id).toBe('example--home-tiles');
    expect(manifest.version).toBe(1);
    expect(manifest.check.ok).toBe(true);
    expect(zipPath.endsWith('example--home-tiles-v1.zip')).toBe(true);

    const {moduleDir} = unpackModule(zipPath, join(tmp(), 'x'));
    expect(readFileSync(join(moduleDir, 'engine.ts'), 'utf8')).toBe(readFileSync(join(TEMPLATE, 'engine.ts'), 'utf8'));

    // tampering with a file after packing breaks the manifest hash
    const entries = zipRead(readFileSync(zipPath));
    const tampered = entries.map((e) => (e.path.endsWith('/engine.ts') ? {path: e.path, data: Buffer.concat([e.data, Buffer.from('\n// x\n')])} : e));
    const tz = join(out, 'tampered.zip');
    writeFileSync(tz, zipWrite(tampered));
    expect(() => unpackModule(tz, join(tmp(), 'y'))).toThrow(/hash mismatch/);

    const games = tmp();
    const logs: string[] = [];
    const lockPath = join(tmp(), 'games.lock.json');
    const r1 = importModule(zipPath, {dryRun: false, quick: true, log: (s) => logs.push(s), gamesDir: games, lockPath});
    expect(r1.ok, logs.join('\n')).toBe(true);
    const lock = JSON.parse(readFileSync(lockPath, 'utf8')) as {games: Record<string, {source: string; version: number; commit: null}>};
    expect(lock.games['example--home-tiles']).toMatchObject({source: 'local', version: 1, commit: null});
    expect(existsSync(join(games, 'example--home-tiles', 'View.tsx'))).toBe(true);
    expect(logs.join('\n')).toMatch(/ADMIN REVIEW/);
    const r2 = importModule(zipPath, {dryRun: false, quick: true, log: (s) => logs.push(s), gamesDir: games});
    expect(r2.ok).toBe(false);
    expect(logs.join('\n')).toMatch(/already used/);
  });

  it('refuses a module that fails the validator', () => {
    const dir = join(tmp(), 'acme--broken');
    scaffold('acme--broken', 'Hỏng', dir);
    const f = join(dir, 'engine.ts');
    writeFileSync(f, readFileSync(f, 'utf8').replace('const n = rows * cols;\n    const k', 'const n = rows * cols + Math.random();\n    const k'));
    const logs: string[] = [];
    const r = importModule(dir, {dryRun: true, quick: true, log: (s) => logs.push(s), gamesDir: tmp()});
    expect(r.ok).toBe(false);
    expect(logs.join('\n')).toMatch(/FAIL engine\.purity/);
  });

  it('hashFiles ignores input order', () => {
    const a = {path: 'a', data: Buffer.from('1')}, b = {path: 'b', data: Buffer.from('2')};
    expect(hashFiles([a, b])).toBe(hashFiles([b, a]));
  });
});

describe('scaffold', () => {
  it('copies the template with the new id and name', () => {
    const dir = join(tmp(), 'acme--river-cross');
    scaffold('acme--river-cross', 'Qua Sông', dir);
    expect(readFileSync(join(dir, 'engine.ts'), 'utf8')).toContain("id: 'acme--river-cross'");
    const meta = readFileSync(join(dir, 'meta.ts'), 'utf8');
    expect(meta).toContain("id: 'acme--river-cross'");
    expect(meta).toContain("name: 'Qua Sông'");
    expect(() => scaffold('Bad_Id', 'X', join(tmp(), 'z'))).toThrow(/namespace/);
    expect(() => scaffold('acme--river-cross', 'Qua Sông', dir)).toThrow(/already exists/);
  });
});
