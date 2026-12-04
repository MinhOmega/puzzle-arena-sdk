// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Regenerates the compact word lists in src/games/_kit/words/data/{en,vi,blocklist}.ts from the original
 * sources documented in src/games/_kit/words/SOURCES.md. Nothing in those files is hand-curated except the
 * small policy lists at the bottom of this script (stop words + extra sensitive words).
 *
 *   node scripts/build-wordlists.ts          (Node ≥ 23 runs TypeScript directly)
 *
 * Downloads (~320 MB) are cached in node_modules/.cache/wordlists. Requires `tar` on PATH.
 */
import {execFileSync} from 'node:child_process';
import {createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, 'node_modules/.cache/wordlists');
const OUT = join(ROOT, 'src/games/_kit/words/data');

const SRC = {
  scowl: {url: 'https://downloads.sourceforge.net/wordlist/scowl-2020.12.07.tar.gz', file: 'scowl-2020.12.07.tar.gz'},
  engNews: {url: 'https://downloads.wortschatz-leipzig.de/corpora/eng_news_2024_300K.tar.gz', file: 'eng_news_2024_300K.tar.gz'},
  vieNews: {url: 'https://downloads.wortschatz-leipzig.de/corpora/vie_news_2022_1M.tar.gz', file: 'vie_news_2022_1M.tar.gz'},
  ldnoobwEn: {
    url: 'https://raw.githubusercontent.com/LDNOOBW/List-of-Dirty-Naughty-Obscene-and-Otherwise-Bad-Words/master/en',
    file: 'block/ldnoobw-en.txt',
  },
  dsojevicEn: {url: 'https://raw.githubusercontent.com/dsojevic/profanity-list/main/en.txt', file: 'block/dsojevic-en.txt'},
  blueEyesVi: {
    url: 'https://raw.githubusercontent.com/blue-eyes-vn/vietnamese-offensive-words/master/vn_offensive_words.txt',
    file: 'block/blueeyes-vi.txt',
  },
} as const;

// ------------------------------------------------------------------ tunables
const EN_KEEP = 16000; // words kept after frequency ranking
const EN_TIER_ENDS = [2500, 6000, 10500, EN_KEEP];
const VI_KEEP = 14000;
const VI_TIER_ENDS = [2500, 6000, 10000, VI_KEEP];
const MIN_LEN = 3;
const MAX_LEN = 14;

async function fetchTo(url: string, file: string) {
  const path = join(CACHE, file);
  if (existsSync(path)) return path;
  mkdirSync(dirname(path), {recursive: true});
  console.log(`download ${url}`);
  const res = await fetch(url, {redirect: 'follow'});
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  writeFileSync(path, Buffer.from(await res.arrayBuffer()));
  return path;
}

function extract(archive: string, member: string): string {
  const dir = join(CACHE, 'x');
  const path = join(dir, member);
  if (!existsSync(path)) {
    mkdirSync(dir, {recursive: true});
    execFileSync('tar', ['-xzf', archive, '-C', dir, member]);
  }
  return path;
}

async function* lines(path: string, encoding: BufferEncoding = 'utf8') {
  const rl = createInterface({input: createReadStream(path, {encoding}), crlfDelay: Infinity});
  for await (const l of rl) yield l;
}

const nfc = (s: string) => s.normalize('NFC');

// ------------------------------------------------------------------ blocklists

function readList(path: string): string[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => nfc(l.trim().toLowerCase()))
    .filter((l) => l && !l.startsWith('#'));
}

/** English: whole-word blocks + roots that are blocked as substrings (no innocent superstrings) */
function englishBlock(): {words: Set<string>; roots: string[]} {
  const words = new Set<string>();
  for (const src of [SRC.ldnoobwEn.file, SRC.dsojevicEn.file])
    for (const l of readList(join(CACHE, src))) if (/^[a-z]+$/.test(l)) words.add(l);
  for (const w of EN_EXTRA_BLOCK) words.add(w);
  return {words, roots: EN_BLOCK_ROOTS};
}

/** Vietnamese: blocked syllables (any word containing one is dropped) + blocked multi-syllable phrases */
function vietnameseBlock(): {syllables: Set<string>; phrases: string[]} {
  const syllables = new Set<string>(VI_EXTRA_BLOCK_SYLLABLES);
  const phrases = [...VI_EXTRA_BLOCK_PHRASES];
  const hasDiacritic = (s: string) => s.normalize('NFD') !== s || /đ/.test(s);
  for (const l of readList(join(CACHE, SRC.blueEyesVi.file))) {
    // teencode / no-diacritic variants are ambiguous with innocent words ("cac" = "các") — only real spellings
    if (!/^[\p{L} ]+$/u.test(l) || !hasDiacritic(l)) continue;
    if (l.includes(' ')) phrases.push(l);
    else syllables.add(l);
  }
  return {syllables, phrases};
}

// ------------------------------------------------------------------ English

async function buildEnglish(block: ReturnType<typeof englishBlock>): Promise<string[][]> {
  const scowl = await fetchTo(SRC.scowl.url, SRC.scowl.file);
  const dict = new Set<string>();
  for (const level of ['10', '20', '35', '40']) {
    for (const kind of ['english-words', 'american-words']) {
      const p = extract(scowl, `scowl-2020.12.07/final/${kind}.${level}`);
      for await (const w of lines(p, 'latin1')) if (/^[a-z]+$/.test(w)) dict.add(w);
    }
  }
  const news = await fetchTo(SRC.engNews.url, SRC.engNews.file);
  const wordsFile = extract(news, 'eng_news_2024_300K/eng_news_2024_300K-words.txt');
  const lower = new Map<string, number>();
  const upper = new Map<string, number>();
  for await (const l of lines(wordsFile)) {
    const [, tok, f] = l.split('\t');
    if (!tok || !f) continue;
    const n = Number(f);
    if (/^[a-z]+$/.test(tok)) lower.set(tok, (lower.get(tok) ?? 0) + n);
    else if (/^[A-Z][a-z]+$/.test(tok)) {
      const k = tok.toLowerCase();
      upper.set(k, (upper.get(k) ?? 0) + n);
    }
  }
  const stop = new Set(EN_STOP);
  const ranked = [...dict]
    .filter((w) => w.length >= MIN_LEN && w.length <= MAX_LEN)
    .filter((w) => !stop.has(w))
    .filter((w) => !block.words.has(w) && !block.roots.some((r) => w.includes(r)))
    .map((w) => ({w, f: lower.get(w) ?? 0, u: upper.get(w) ?? 0}))
    // proper-noun-ish words are mostly capitalized even mid-sentence
    .filter((x) => x.f >= 3 && x.u <= x.f * 3)
    .sort((a, b) => b.f - a.f || (a.w < b.w ? -1 : 1))
    .slice(0, EN_KEEP)
    .map((x) => x.w);
  return tiersOf(ranked, EN_TIER_ENDS);
}

// ------------------------------------------------------------------ Vietnamese

const VI_LETTERS = /^[a-zàáảãạăằắẳẵặâầấẩẫậđèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ]+$/u;
/** structural check of a Vietnamese syllable (onset + vowel nucleus + coda) — rejects loanwords like "video" */
const VI_SHAPE = /^(ngh|ng|nh|ch|gh|gi|kh|ph|qu|th|tr|[bcdghklmnprstvx])?[aeiouy]{1,3}(ch|nh|ng|[cmnpt])?$/;
const isViSyllable = (t: string) =>
  VI_LETTERS.test(t) && VI_SHAPE.test(t.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd'));

/**
 * Vietnamese words mined from the Leipzig news corpus:
 *  - candidates = adjacent lowercase syllable pairs (proper nouns are capitalized → excluded), never across
 *    punctuation, both syllables structurally Vietnamese, neither a grammatical function word;
 *  - kept when frequent and strongly associated (pointwise mutual information);
 *  - a pair that is mostly the fragment of a longer word ("mạng xã" ← "mạng xã hội") is dropped, and the
 *    3-syllable word itself is kept when it is equally cohesive.
 */
async function buildVietnamese(block: ReturnType<typeof vietnameseBlock>): Promise<string[][]> {
  const arc = await fetchTo(SRC.vieNews.url, SRC.vieNews.file);
  const sentences = extract(arc, 'vie_news_2022_1M/vie_news_2022_1M-sentences.txt');
  /** calls fn with each run of consecutive valid lowercase syllables */
  const runs = async (fn: (toks: string[], afterWord: boolean) => void) => {
    for await (const l of lines(sentences)) {
      const text = nfc(l.slice(l.indexOf('\t') + 1));
      for (const chunk of text.split(/[^\p{L}\p{N} ]+/u)) {
        // afterWord: the run starts right after another word (e.g. a capitalized one: "Công ty cổ phần")
        let cur: string[] = [];
        let afterWord = false;
        for (const t of chunk.split(' ')) {
          if (!t) continue;
          if (isViSyllable(t)) cur.push(t);
          else {
            if (cur.length) fn(cur, afterWord);
            cur = [];
            afterWord = true;
          }
        }
        if (cur.length) fn(cur, afterWord);
      }
    }
  };
  const uni = new Map<string, number>();
  const bi = new Map<string, number>();
  let tokens = 0;
  await runs((toks) => {
    for (let i = 0; i < toks.length; i++) {
      tokens++;
      uni.set(toks[i]!, (uni.get(toks[i]!) ?? 0) + 1);
      if (i) {
        const k = `${toks[i - 1]} ${toks[i]}`;
        bi.set(k, (bi.get(k) ?? 0) + 1);
      }
    }
  });
  const stop = new Set(VI_STOP);
  const blocked = (w: string) => w.split(' ').some((s) => block.syllables.has(s)) || block.phrases.some((p) => ` ${w} `.includes(` ${p} `));
  const pmi = (f: number, ...parts: string[]) => Math.log2((f * tokens ** (parts.length - 1)) / parts.reduce((a, p) => a * (uni.get(p) ?? 1), 1));
  const pairs = new Map<string, number>();
  for (const [k, f] of bi) {
    if (f < 15) continue;
    const [a, b] = k.split(' ') as [string, string];
    if (a === b || stop.has(a) || stop.has(b)) continue;
    if (pmi(f, a, b) < 5.5) continue;
    pairs.set(k, f);
  }
  // second pass: how often each candidate pair is extended to the left / right
  const left = new Map<string, Map<string, number>>();
  const right = new Map<string, Map<string, number>>();
  const bump = (m: Map<string, Map<string, number>>, k: string, x: string) => {
    let mm = m.get(k);
    if (!mm) m.set(k, (mm = new Map()));
    mm.set(x, (mm.get(x) ?? 0) + 1);
  };
  await runs((toks, afterWord) => {
    for (let i = 1; i < toks.length; i++) {
      const k = `${toks[i - 1]} ${toks[i]}`;
      if (!pairs.has(k)) continue;
      if (i >= 2) bump(left, k, toks[i - 2]!);
      else if (afterWord) bump(left, k, '<word>');
      if (i + 1 < toks.length) bump(right, k, toks[i + 1]!);
    }
  });
  const top = (m: Map<string, number> | undefined): [string, number] => {
    let best: [string, number] = ['', 0];
    for (const e of m ?? []) if (e[1] > best[1]) best = e;
    return best;
  };
  const out = new Map<string, number>();
  for (const [k, f] of pairs) {
    const [lx, lf] = top(left.get(k));
    const [ry, rf] = top(right.get(k));
    if (lf / f >= 0.45) continue; // fragment of "x a b"
    if (rf / f >= 0.45) {
      // fragment of "a b y": keep the trigram when it is itself cohesive
      const [, b] = k.split(' ') as [string, string];
      const tri = `${k} ${ry}`;
      const byf = bi.get(`${b} ${ry}`) ?? 0;
      // …and only when the trigram is not itself the start of a longer phrase ("biến đổi khí" ← "… khí hậu")
      const [, byNext] = top(right.get(`${b} ${ry}`));
      const closed = pairs.has(`${b} ${ry}`) && byNext / byf < 0.45;
      if (!stop.has(ry) && rf >= 15 && byf > 0 && rf / byf >= 0.45 && closed) out.set(tri, rf);
      continue;
    }
    void lx;
    out.set(k, f);
  }
  const cand = [...out]
    .filter(([w]) => {
      const len = Array.from(w.replace(/ /g, '')).length;
      // a word without any Vietnamese mark is usually unaccented text or English ("so hom nay", "me to the")
      return len >= 4 && len <= MAX_LEN && !blocked(w) && /[^a-z ]/.test(w);
    })
    .sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1))
    .slice(0, VI_KEEP)
    .map(([w]) => w);
  const n = cand.length;
  return tiersOf(cand, VI_TIER_ENDS.map((e) => Math.round((e / VI_KEEP) * n)));
}

function tiersOf(ranked: string[], ends: number[]): string[][] {
  const out: string[][] = [];
  let start = 0;
  for (const end of ends) {
    out.push(ranked.slice(start, end).sort());
    start = end;
  }
  return out;
}

function emit(name: string, constName: string, tiers: string[][], note: string) {
  for (const t of tiers) for (const w of t) if (w.includes('`') || w.includes('$')) throw new Error(`bad char in ${w}`);
  const body = tiers.map((t) => `\`${t.join('\n')}\``).join(',\n');
  const src = `// GENERATED by scripts/build-wordlists.ts — do not edit by hand. ${note}\n// Sources and licenses: ../SOURCES.md\nexport const ${constName}: readonly string[] = [\n${body},\n];\n`;
  writeFileSync(join(OUT, `${name}.ts`), src);
  const gz = gzipSync(src).length;
  console.log(`${name}.ts: ${tiers.map((t) => t.length).join(' / ')} words, ${(src.length / 1024).toFixed(0)} KB raw, ${(gz / 1024).toFixed(1)} KB gz`);
}

async function main() {
  mkdirSync(OUT, {recursive: true});
  for (const k of ['ldnoobwEn', 'dsojevicEn', 'blueEyesVi'] as const) await fetchTo(SRC[k].url, SRC[k].file);
  const enBlock = englishBlock();
  const viBlock = vietnameseBlock();
  emit('en', 'EN_TIERS', await buildEnglish(enBlock), 'SCOWL 2020.12.07 (levels ≤ 40) ranked by Leipzig eng_news_2024_300K.');
  emit('vi', 'VI_TIERS', await buildVietnamese(viBlock), 'Compounds mined from Leipzig vie_news_2022_1M.');
  // blocklists are shipped for tests and for scanning word-search filler; keep them as data, not code
  const blk = `// GENERATED by scripts/build-wordlists.ts — do not edit by hand.
// Sources and licenses: ../SOURCES.md. Used by tests (no blocked word may ever be generated) and by the
// word-search filler scan (random letters must not spell one of these).
export const EN_BLOCK_WORDS = \`${[...enBlock.words].sort().join('\n')}\`;
export const EN_BLOCK_ROOTS = \`${enBlock.roots.join('\n')}\`;
export const VI_BLOCK_SYLLABLES = \`${[...viBlock.syllables].sort().join('\n')}\`;
export const VI_BLOCK_PHRASES = \`${viBlock.phrases.sort().join('\n')}\`;
`;
  writeFileSync(join(OUT, 'blocklist.ts'), blk);
  console.log(`blocklist.ts: en ${enBlock.words.size} words + ${enBlock.roots.length} roots, vi ${viBlock.syllables.size} syllables + ${viBlock.phrases.length} phrases`);
}

// ------------------------------------------------------------------ policy lists (the only hand-written data)

/** grammatical/function words: valid but make boring puzzles */
const EN_STOP = `a an the and or but nor so yet for of to in on at by with from into onto upon over under about above
below after before since until than then that this these those there here where when which while who whom whose why
how what whatever whoever is am are was were be been being have has had having do does did doing done will would
shall should can could may might must not no yes its it he she they them their theirs his her hers him we us our ours
you your yours me my mine myself yourself himself herself itself ourselves themselves one ones some any each every all
both either neither few many much more most less least other another such own same just only also very too again ever
never always often still even else however therefore though although because unless whether per via etc let lets get
gets got getting going gone make makes made say says said thing things way ways lot lots`.split(/\s+/);

/** extra English words blocked whole (sexual, drugs, slurs, extreme violence) on top of the downloaded lists */
const EN_EXTRA_BLOCK = `sex sexy sexual sexually sexuality sexism sexist nude nudes nudity naked porn porno sperm semen
condom condoms orgasm erotic erection horny lust lusty brothel brothels prostitute prostitutes prostitution stripper
strippers hooker hookers pimp pimps rape raped raping rapes rapist kill killed killing kills killer killers murder
murdered murderer murders suicide suicides drug drugs cocaine heroin meth marijuana cannabis opium narcotic narcotics
nazi nazis hitler terrorist terrorists terrorism genocide massacre slaughter torture tortured abortion abortions
bitch bitches bastard bastards damn damned hell crap piss pissed`.split(/\s+/);

/** substrings that never occur inside an innocent common English word */
const EN_BLOCK_ROOTS = ['fuck', 'shit', 'cunt', 'nigg', 'fagg', 'slut', 'whore', 'porn', 'bitch', 'dildo', 'masturb', 'orgasm', 'penis', 'vagin', 'pussy', 'wank', 'boob', 'rapist', 'erotic', 'nazi'];

/** Vietnamese grammatical syllables — a pair containing one is almost always a phrase, not a word */
const VI_STOP = `của các những đã được đang sẽ là và với này đó kia thì mà nhưng cũng rất lại vẫn đều chỉ nên nếu vì bị để
khi trong theo tại về hay hoặc mỗi mọi cả ấy nào gì ai đâu sao thế vậy như hơn nhất rồi đây nữa thôi luôn cùng nhau chúng
tôi ta mình họ nó hắn chiếc cái ngày tháng năm việc điều đến vào cho trên dưới ra lên xuống hãy mấy lắm thêm khoảng`.split(/\s+/);

/** Vietnamese sensitive syllables blocked in any word (sexual, vulgar, drugs, killing) */
const VI_EXTRA_BLOCK_SYLLABLES = `lồn đĩ điếm dâm đụ địt đéo cặc buồi nứng hiếp giết túy phiện heroin`.split(/\s+/);
/** Vietnamese sensitive multi-syllable phrases */
const VI_EXTRA_BLOCK_PHRASES = ['xả súng', 'bay lắc', 'thuốc lắc', 'cần sa', 'xâm hại', 'tình dục', 'làm tình', 'khỏa thân', 'khoả thân', 'tự tử', 'tự sát', 'mọi rợ', 'thảm sát', 'ấu dâm', 'cưỡng bức', 'bạo dâm', 'sát hại', 'sát nhân'];

await main();
