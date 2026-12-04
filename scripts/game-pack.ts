// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * game-pack: package a game module for submission, and unpack a submitted package safely.
 *
 *   node scripts/game-pack.ts <module-dir> --author "Name <email>" [--out <dir>] [--force]
 *       runs `game-check --quick`, refuses on failure (--force packs anyway, the manifest records it), then writes
 *       <out>/<id>-v<engine.version>.zip:  manifest.json + <id>/<module files>
 *
 *   node scripts/game-pack.ts --unpack <zip> <empty-dest-dir>
 *       safe extraction (used by game-import): rejects absolute/.. paths, symlinks, encryption, ZIP64, more than
 *       300 entries, files > 5 MB or > 20 MB in total, CRC errors. Prints the manifest JSON on stdout.
 *
 * The zip is deterministic (sorted entries, fixed 1980-01-01 timestamps), so the same module gives the same bytes.
 * manifest.hash = sha256 over "path\0sha256(file)\n" lines of the module files in path order; game-import
 * recomputes it after extraction and refuses a mismatch.
 */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve, sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {crc32, deflateRawSync, inflateRawSync} from 'node:zlib';

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(SCRIPT), '..');

export const MANIFEST_FORMAT = 'puzzle-arena-game';
export const LIMITS = {entries: 300, fileBytes: 5 * 1024 * 1024, totalBytes: 20 * 1024 * 1024};

export interface Manifest {
  format: typeof MANIFEST_FORMAT;
  formatVersion: 1;
  id: string;
  /** engine.version (integer, bumped when rules/generation change) */
  version: number;
  author: string;
  /** sha256 over the module files, see hashFiles() */
  hash: string;
  files: {path: string; size: number; sha256: string}[];
  check: {ok: boolean; validatorVersion: number; summary: Record<string, number>; quick: boolean};
  packedAt: string;
}

// ------------------------------------------------------------------ hashing

export function listModuleFiles(dir: string, base = dir, out: string[] = []): string[] {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.DS_Store') continue;
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`symlink not allowed: ${relative(base, p)}`);
    if (st.isDirectory()) listModuleFiles(p, base, out);
    else out.push(relative(base, p).split(sep).join('/'));
  }
  return out.sort();
}

const sha256 = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

export function hashFiles(files: {path: string; data: Uint8Array}[]): string {
  const lines = files
    .slice()
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\0${sha256(f.data)}\n`)
    .join('');
  return `sha256:${sha256(lines)}`;
}

// ------------------------------------------------------------------ zip (store/deflate, no ZIP64)

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01

export function zipWrite(entries: {path: string; data: Uint8Array}[]): Buffer {
  const sorted = entries.slice().sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of sorted) {
    const name = Buffer.from(e.path, 'utf8');
    const deflated = deflateRawSync(e.data, {level: 9});
    const useDeflate = deflated.length < e.data.length;
    const body = useDeflate ? deflated : Buffer.from(e.data);
    const crc = crc32(e.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(useDeflate ? 8 : 0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by: Unix
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(useDeflate ? 8 : 0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file, rw-r--r--
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/** strict, safe reader for untrusted zips */
export function zipRead(buf: Buffer, limits = LIMITS): {path: string; data: Buffer}[] {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('not a zip file (no end of central directory)');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error('ZIP64 is not supported');
  if (count > limits.entries) throw new Error(`too many entries (${count} > ${limits.entries})`);
  if (cdOffset + cdSize > buf.length) throw new Error('corrupt central directory');
  const out: {path: string; data: Buffer}[] = [];
  const seen = new Set<string>();
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt central directory entry');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const attrs = buf.readUInt32LE(p + 38);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    if (flags & 1) throw new Error(`${name}: encrypted entries are not allowed`);
    if (((attrs >>> 16) & 0o170000) === 0o120000) throw new Error(`${name}: symlinks are not allowed`);
    if (name.endsWith('/')) continue; // directory entry
    if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name) || name.split('/').some((s) => s === '..' || s === '.' || s === '')) {
      throw new Error(`unsafe path in zip: '${name}'`);
    }
    if (seen.has(name)) throw new Error(`duplicate entry '${name}'`);
    seen.add(name);
    if (size > limits.fileBytes) throw new Error(`${name}: ${size} bytes > ${limits.fileBytes}`);
    total += size;
    if (total > limits.totalBytes) throw new Error(`zip expands to more than ${limits.totalBytes} bytes`);
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error(`${name}: corrupt local header`);
    const lNameLen = buf.readUInt16LE(localOff + 26), lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const body = buf.subarray(start, start + compSize);
    let data: Buffer;
    if (method === 0) data = Buffer.from(body);
    else if (method === 8) data = inflateRawSync(body, {maxOutputLength: limits.fileBytes});
    else throw new Error(`${name}: compression method ${method} is not supported`);
    if (data.length !== size) throw new Error(`${name}: size mismatch`);
    if ((crc32(data) >>> 0) !== crc) throw new Error(`${name}: CRC mismatch`);
    out.push({path: name, data});
  }
  return out;
}

// ------------------------------------------------------------------ pack / unpack

interface CheckJson {
  ok: boolean;
  id: string;
  validatorVersion: number;
  summary: Record<string, number>;
  quick: boolean;
  metrics: {engineVersion?: number};
  rules: {id: string; status: string; message: string}[];
}

export function runValidator(dir: string, args: string[]): CheckJson {
  const res = spawnSync(process.execPath, [join(REPO, 'scripts/game-check.ts'), dir, '--json', ...args], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30 * 60_000});
  try {
    return JSON.parse(res.stdout) as CheckJson;
  } catch {
    throw new Error(`game-check did not return a report (exit ${res.status}): ${(res.stderr || res.stdout).slice(-800)}`);
  }
}

export function packModule(dir: string, opts: {author: string; outDir: string; force?: boolean; report?: CheckJson}): {zipPath: string; manifest: Manifest; report: CheckJson} {
  const abs = resolve(dir);
  const report = opts.report ?? runValidator(abs, ['--quick', '--no-tests']);
  if (!report.ok && !opts.force) {
    const fails = report.rules.filter((r) => r.status === 'fail').map((r) => `  ${r.id}: ${r.message}`).join('\n');
    throw new Error(`game-check failed, not packaging (use --force to pack anyway):\n${fails}`);
  }
  const version = report.metrics.engineVersion;
  if (!Number.isInteger(version)) throw new Error('could not read engine.version from the validator report');
  const files = listModuleFiles(abs).map((path) => ({path, data: readFileSync(join(abs, path))}));
  const manifest: Manifest = {
    format: MANIFEST_FORMAT,
    formatVersion: 1,
    id: report.id,
    version: version!,
    author: opts.author,
    hash: hashFiles(files),
    files: files.map((f) => ({path: f.path, size: f.data.length, sha256: sha256(f.data)})),
    check: {ok: report.ok, validatorVersion: report.validatorVersion, summary: report.summary, quick: report.quick},
    packedAt: new Date().toISOString(),
  };
  const zip = zipWrite([
    {path: 'manifest.json', data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)},
    ...files.map((f) => ({path: `${report.id}/${f.path}`, data: f.data})),
  ]);
  mkdirSync(opts.outDir, {recursive: true});
  const zipPath = join(resolve(opts.outDir), `${report.id}-v${version}.zip`);
  writeFileSync(zipPath, zip);
  return {zipPath, manifest, report};
}

/** extract into an EMPTY directory; returns the manifest and the module root (<dest>/<id>) */
export function unpackModule(zipPath: string, dest: string): {manifest: Manifest; moduleDir: string} {
  if (existsSync(dest) && readdirSync(dest).length) throw new Error(`destination is not empty: ${dest}`);
  const entries = zipRead(readFileSync(zipPath));
  const man = entries.find((e) => e.path === 'manifest.json');
  if (!man) throw new Error('manifest.json is missing');
  const manifest = JSON.parse(man.data.toString('utf8')) as Manifest;
  if (manifest.format !== MANIFEST_FORMAT || manifest.formatVersion !== 1) throw new Error('unknown manifest format');
  if (typeof manifest.id !== 'string' || !/^[a-z0-9-]+$/.test(manifest.id)) throw new Error(`bad manifest id '${manifest.id}'`);
  const prefix = `${manifest.id}/`;
  const files = entries.filter((e) => e.path !== 'manifest.json');
  const stray = files.filter((e) => !e.path.startsWith(prefix));
  if (stray.length) throw new Error(`files outside ${prefix}: ${stray.map((e) => e.path).join(', ')}`);
  const moduleFiles = files.map((e) => ({path: e.path.slice(prefix.length), data: e.data}));
  const hash = hashFiles(moduleFiles);
  if (hash !== manifest.hash) throw new Error(`hash mismatch: manifest ${manifest.hash}, files ${hash} (the package was modified after packing)`);
  const moduleDir = join(dest, manifest.id);
  for (const f of moduleFiles) {
    const target = join(moduleDir, ...f.path.split('/'));
    if (!target.startsWith(moduleDir + sep)) throw new Error(`unsafe path '${f.path}'`);
    mkdirSync(dirname(target), {recursive: true});
    writeFileSync(target, f.data, {mode: 0o644});
  }
  return {manifest, moduleDir};
}

// ------------------------------------------------------------------ CLI

function main() {
  const argv = process.argv.slice(2);
  try {
    if (argv[0] === '--unpack') {
      const [, zip, dest] = argv;
      if (!zip || !dest) throw new Error('usage: game-pack.ts --unpack <zip> <empty-dest-dir>');
      const {manifest, moduleDir} = unpackModule(resolve(zip), resolve(dest));
      process.stdout.write(`${JSON.stringify({manifest, moduleDir})}\n`);
      return;
    }
    let dir: string | null = null, author = '', outDir = process.cwd(), force = false;
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--author') author = argv[++i] ?? '';
      else if (a === '--out') outDir = argv[++i] ?? outDir;
      else if (a === '--force') force = true;
      else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
      else dir = a;
    }
    if (!dir || !author.trim()) throw new Error('usage: node scripts/game-pack.ts <module-dir> --author "Name <email>" [--out <dir>] [--force]');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
    const {zipPath, manifest, report} = packModule(dir, {author: author.trim(), outDir, force});
    console.log(`packed ${manifest.id} v${manifest.version} (${manifest.files.length} files) → ${zipPath}`);
    console.log(`hash ${manifest.hash}`);
    console.log(`game-check (quick): ${report.ok ? 'PASS' : 'FAIL (forced)'} · ${report.summary.pass} pass · ${report.summary.fail} fail · ${report.summary.warn} warn`);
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
