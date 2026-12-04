// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * End-to-end: start the server over stdio with the official client and call every tool.
 *   cd tools/mcp && npm test        (node:test, no extra dependencies)
 */
import {after, before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(HERE, '../server.ts');
const tmp = mkdtempSync(join(tmpdir(), 'pa-mcp-test-'));

type Text = {type: string; text: string};
let client: Client;

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = (await client.callTool({name, arguments: args}, undefined, {timeout: 600_000})) as {content: Text[]; isError?: boolean};
  return {text: r.content.map((c) => c.text).join('\n'), content: r.content, isError: !!r.isError};
};

before(async () => {
  client = new Client({name: 'pa-mcp-test', version: '0.0.0'});
  await client.connect(new StdioClientTransport({command: process.execPath, args: [SERVER], stderr: 'pipe'}));
});
after(async () => {
  await client?.close();
  rmSync(tmp, {recursive: true, force: true});
});

describe('puzzle-arena-sdk MCP server', () => {
  it('lists the six tools', async () => {
    const {tools} = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['get_contract', 'get_design_tokens', 'package_game', 'preview_game', 'scaffold_game', 'validate_game']);
  });

  it('get_contract returns the contract and the SDK guide', async () => {
    const r = await call('get_contract');
    assert.equal(r.isError, false);
    assert.match(r.text, /export interface GameEngine/);
    assert.match(r.text, /Puzzle Arena Game SDK/);
  });

  it('get_design_tokens returns real Astryx tokens and the palette', async () => {
    const r = await call('get_design_tokens');
    const data = JSON.parse(r.text) as {tokens: Record<string, string[]>; palette: {colors: string[]; symbols: string[]}};
    assert.ok(data.tokens.duration!.includes('--duration-fast'));
    assert.ok(data.tokens.spacing!.includes('--spacing-4'));
    assert.equal(data.palette.colors.length, data.palette.symbols.length);
  });

  it('scaffold_game → validate_game → preview_game → package_game', async () => {
    const dir = join(tmp, 'acme--river-cross');
    const s = await call('scaffold_game', {id: 'acme--river-cross', name: 'Qua Sông', out: dir});
    assert.equal(s.isError, false, s.text);
    assert.match(readFileSync(join(dir, 'meta.ts'), 'utf8'), /name: 'Qua Sông'/);

    const bad = await call('scaffold_game', {id: 'NotValid', name: 'X'});
    assert.equal(bad.isError, true);

    const v = await call('validate_game', {path: dir, quick: true, tests: false});
    assert.equal(v.isError, false, v.text);
    const report = JSON.parse(v.content[1]!.text) as {ok: boolean; id: string};
    assert.equal(report.ok, true, v.content[0]!.text);
    assert.equal(report.id, 'acme--river-cross');

    const p = await call('preview_game', {path: dir});
    assert.match(p.text, /\/dev\/acme--river-cross/);
    assert.match(p.text, /cp -R/); // outside src/games: explains how to bring it in

    const out = join(tmp, 'out');
    const k = await call('package_game', {path: dir, author: 'MCP test', outDir: out});
    assert.equal(k.isError, false, k.text);
    assert.ok(existsSync(join(out, 'acme--river-cross-v1.zip')));
  });
});
