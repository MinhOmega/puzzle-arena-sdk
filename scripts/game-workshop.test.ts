// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {createServer, type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {hashFiles, listModuleFiles} from './game-pack';
import {scaffold} from './game-new';
import {hashDir, install, readLock, sha256Hex, treeHashOf, unifiedDiff, update, verify, type ApprovedVersion, type Opts, type Registry} from './game-workshop';

const REPO = resolve(__dirname, '..');
const roots: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'gws-test-'));
  roots.push(d);
  return d;
};
afterAll(() => roots.forEach((d) => rmSync(d, {recursive: true, force: true})));

const ID = 'acme--tiles';
const SHA = (c: string) => c.repeat(40);

/** a workshop-format game: the template + game.json + a screenshot, with a given engine.version */
function makeGame(dir: string, version: number) {
  scaffold(ID, 'Ô Gạch', dir);
  const eng = join(dir, 'engine.ts');
  writeFileSync(eng, readFileSync(eng, 'utf8').replace('  version: 1,', `  version: ${version},`).replace('"Về Chỗ" (Home Tiles)', `"Ô Gạch" v${version}`));
  mkdirSync(join(dir, 'assets'), {recursive: true});
  writeFileSync(join(dir, 'assets/screenshot-phone.png'), Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  writeFileSync(join(dir, 'game.json'), JSON.stringify({id: ID, name: 'Ô Gạch', description: 'Game thử nghiệm.', author: 'Acme', github: 'acme', license: 'MIT', screenshots: ['assets/screenshot-phone.png'], sdkVersion: 1}, null, 2));
}

function entryFor(dir: string, version: number, commit: string, extra: Partial<ApprovedVersion> = {}): ApprovedVersion {
  const {treeHash, files} = hashDir(dir);
  return {version, commit, tag: `${ID}@${version}`, treeHash, files, approvedBy: ['MinhOmega'], approvedAt: '2026-12-04T10:00:00.000Z', license: 'MIT', author: 'acme', ...extra};
}

const registry = (versions: ApprovedVersion[]): Registry => ({schemaVersion: 1, hashAlgorithm: 'sha256-tree-v1', games: {[ID]: {versions}}});

function opts(over: Partial<Opts> = {}): Opts {
  const base = tmp();
  mkdirSync(join(base, 'games'));
  return {lock: join(base, 'games.lock.json'), gamesDir: join(base, 'games'), log: () => {}, quick: true, now: '2026-12-04T12:00:00.000Z', ...over};
}

describe('sha256-tree-v1', () => {
  it('golden vector (identical in the workshop repo)', () => {
    const fs = [['b/c.ts', 'x'], ['a.txt', 'hello\n'], ['assets/π.json', '{}']].map(([path, data]) => ({path: path!, sha256: sha256Hex(data!)}));
    expect(treeHashOf(fs)).toBe('sha256:60bc1adf3f13c6e18928b5332bcfe5d64b57475b939a269d09eafe1876a9c948');
  });
  it('equals game:pack hashFiles', () => {
    const t = join(REPO, 'sdk/template');
    expect(hashDir(t).treeHash).toBe(hashFiles(listModuleFiles(t).map((path) => ({path, data: readFileSync(join(t, path))}))));
  });
});

describe('install from a local workshop checkout', () => {
  let ws: string;
  let v1: ApprovedVersion;
  beforeAll(() => {
    ws = tmp();
    makeGame(join(ws, 'games', ID), 1);
    v1 = entryFor(join(ws, 'games', ID), 1, SHA('a'));
    mkdirSync(join(ws, 'registry'));
    writeFileSync(join(ws, 'registry/approved.json'), JSON.stringify(registry([v1])));
  });

  it('installs an approved version, records the pin, verify passes, tampering fails verify', async () => {
    const o = opts({registry: ws});
    const rec = await install(`${ID}@1`, o);
    expect(rec).toMatchObject({id: ID, version: 1, source: 'workshop', commit: SHA('a'), treeHash: v1.treeHash, approvedBy: ['MinhOmega']});
    expect(readLock(o.lock).games[ID]?.treeHash).toBe(v1.treeHash);
    expect((await verify(o)).ok).toBe(true);
    await expect(install(`${ID}@1`, o)).rejects.toThrow(/already installed/);
    writeFileSync(join(o.gamesDir, ID, 'engine.ts'), readFileSync(join(o.gamesDir, ID, 'engine.ts'), 'utf8') + '\n// hand edit\n');
    const v = await verify(o);
    expect(v.ok).toBe(false);
    expect(v.errors.join()).toMatch(/content changed since install of the approved v1/);
  });

  it('refuses unapproved, revoked and modified versions', async () => {
    await expect(install(`${ID}@9`, opts({registry: ws}))).rejects.toThrow(/not approved/);
    const ws2 = tmp();
    cpSync(ws, ws2, {recursive: true});
    writeFileSync(join(ws2, 'registry/approved.json'), JSON.stringify(registry([{...v1, revoked: {at: '2026-12-05T00:00:00.000Z', by: 'MinhOmega', reason: 'exfiltration'}}])));
    await expect(install(`${ID}@1`, opts({registry: ws2}))).rejects.toThrow(/REVOKED.*exfiltration/);
    const ws3 = tmp();
    cpSync(ws, ws3, {recursive: true});
    writeFileSync(join(ws3, 'games', ID, 'View.tsx'), readFileSync(join(ws3, 'games', ID, 'View.tsx'), 'utf8').replace('Về chỗ', 'Ve cho'));
    await expect(install(`${ID}@1`, opts({registry: ws3}))).rejects.toThrow(/View\.tsx: content differs from the approved/);
  });

  it('flags a workshop game without a lock entry', async () => {
    const o = opts();
    cpSync(join(ws, 'games', ID), join(o.gamesDir, ID), {recursive: true});
    const v = await verify(o);
    expect(v.ok).toBe(false);
    expect(v.errors.join()).toMatch(/no games\.lock\.json entry/);
  });
});

describe('remote (raw files at the pinned commit) + update with diff review', () => {
  let server: Server;
  let reg: Registry;
  const files = new Map<string, Buffer>(); // url path → bytes
  let tamper: string | null = null;

  beforeAll(async () => {
    const src = tmp();
    makeGame(join(src, 'v1'), 1);
    makeGame(join(src, 'v2'), 2);
    for (const [dir, commit] of [['v1', SHA('a')], ['v2', SHA('b')]] as const) {
      for (const p of listModuleFiles(join(src, dir))) files.set(`/acme/workshop/${commit}/games/${ID}/${p}`, readFileSync(join(src, dir, p)));
    }
    reg = registry([entryFor(join(src, 'v1'), 1, SHA('a')), entryFor(join(src, 'v2'), 2, SHA('b'))]);
    server = createServer((req, res) => {
      const url = decodeURIComponent(req.url ?? '');
      if (url === '/acme/workshop/main/registry/approved.json') return res.end(JSON.stringify(reg));
      const body = files.get(url);
      if (!body) return res.writeHead(404).end();
      res.end(url === tamper ? Buffer.concat([body, Buffer.from('//x')]) : body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.PA_WORKSHOP_RAW_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    delete process.env.PA_WORKSHOP_RAW_BASE;
    await new Promise((r) => server.close(r));
  });

  it('install v1, review the v2 diff, update with --yes, then revocation fails verify --online', async () => {
    const logs: string[] = [];
    const o = opts({registry: 'github:acme/workshop', log: (s) => logs.push(s)});
    await install(`${ID}@1`, o);
    expect(readLock(o.lock).games[ID]?.commit).toBe(SHA('a'));

    expect(await update(ID, o)).toBe('reviewed');
    const out = logs.join('\n');
    expect(out).toMatch(/v1 \(aaaaaaaaaaaa\) → v2 \(bbbbbbbbbbbb\)/);
    expect(out).toMatch(/^-  version: 1,$/m);
    expect(out).toMatch(/^\+  version: 2,$/m);
    expect(readLock(o.lock).games[ID]?.version).toBe(1); // nothing installed without --yes

    expect(await update(ID, {...o, yes: true})).toBe('installed');
    const lock = readLock(o.lock).games[ID]!;
    expect(lock).toMatchObject({version: 2, commit: SHA('b'), treeHash: reg.games[ID]!.versions[1]!.treeHash});
    expect((await verify({...o, online: true})).ok).toBe(true);
    expect(await update(ID, o)).toBe('up-to-date');

    reg.games[ID]!.versions[1]!.revoked = {at: '2026-12-06T00:00:00.000Z', by: 'MinhOmega', reason: 'cheating backdoor'};
    const v = await verify({...o, online: true});
    expect(v.ok).toBe(false);
    expect(v.errors.join()).toMatch(/REVOKED.*cheating backdoor/);
    delete reg.games[ID]!.versions[1]!.revoked;
  });

  it('refuses bytes that differ from the approved digest', async () => {
    tamper = `/acme/workshop/${SHA('a')}/games/${ID}/engine.ts`;
    try {
      await expect(install(`${ID}@1`, opts({registry: 'github:acme/workshop'}))).rejects.toThrow(/engine\.ts: content differs/);
    } finally {
      tamper = null;
    }
  });
});

describe('unified diff', () => {
  it('produces hunks with context', () => {
    const a = Array.from({length: 20}, (_, i) => `line ${i}`).join('\n');
    const b = a.replace('line 5', 'LINE 5').replace('line 18', 'line 18\nnew');
    const d = unifiedDiff('x.ts', a, b);
    expect(d).toContain('-line 5\n+LINE 5');
    expect(d).toContain('+new');
    expect(d.match(/^@@/gm)!.length).toBe(2);
  });
});

describe('this repository', () => {
  it('game:verify passes: installed workshop games match games.lock.json', async () => {
    const r = await verify({lock: join(REPO, 'games.lock.json'), gamesDir: join(REPO, 'src/games'), log: () => {}});
    expect(r.errors, r.errors.join('\n')).toEqual([]);
  });
});
