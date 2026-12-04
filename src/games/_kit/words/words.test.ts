// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {describe, expect, it} from 'vitest';
import {createRng} from '../../../shared/rng';
import {LANGUAGES, TIER_COUNT, dictionary, dictionarySize, isDictionaryWord, letters, normalizeAnswer, pickWords, stripDiacritics, syllableGroups} from './index';
import {isBlocked} from './blocked';

describe('dictionaries', () => {
  it.each(LANGUAGES)('%s: size, tiers, well-formed entries', (lang) => {
    const d = dictionary(lang);
    expect(d.tiers).toHaveLength(TIER_COUNT);
    expect(dictionarySize(lang)).toBeGreaterThanOrEqual(5000);
    expect(dictionarySize(lang)).toBeLessThanOrEqual(20000);
    const all = d.tiers.flat();
    expect(new Set(all).size).toBe(all.length);
    // letters only: no digits, hyphens, apostrophes; proper nouns are not in the (lowercase) sources
    const shape = lang === 'en' ? /^[A-Z]{3,14}$/ : /^[A-ZÀ-ỸĐ]+( [A-ZÀ-ỸĐ]+){1,2}$/u;
    expect(all.filter((w) => w !== w.normalize('NFC') || !shape.test(w))).toEqual([]);
    // every letter is one code point (grapheme tiles)
    expect(all.filter((w) => letters(w).some((ch) => ch.length !== 1))).toEqual([]);
  });

  it.each(LANGUAGES)('%s: no blocked word in the dictionary', (lang) => {
    const bad = dictionary(lang).tiers.flat().filter(isBlocked);
    expect(bad).toEqual([]);
  });

  it('spot checks: common words present, sensitive words absent', () => {
    const en = new Set(dictionary('en').tiers.flat());
    for (const w of ['HOUSE', 'WATER', 'SCHOOL', 'FRIEND']) expect(en.has(w)).toBe(true);
    for (const w of ['FUCK', 'SEX', 'PORN', 'NAZI', 'COCAINE']) expect(en.has(w)).toBe(false);
    const vi = new Set(dictionary('vi').tiers.flat());
    for (const w of ['HỌC SINH', 'GIÁO VIÊN', 'MÁY BAY', 'BÓNG ĐÁ']) expect(vi.has(w)).toBe(true);
    for (const w of ['TÌNH DỤC', 'MA TÚY', 'TỰ TỬ']) expect(vi.has(w)).toBe(false);
  });

  it('pickWords is deterministic, distinct, respects length and tiers, widens when needed', () => {
    const opts = {count: 8, minLen: 5, maxLen: 7, minTier: 1, maxTier: 1};
    const a = pickWords('en', createRng('p'), opts);
    expect(a).toEqual(pickWords('en', createRng('p'), opts));
    expect(new Set(a).size).toBe(8);
    const t1 = new Set(dictionary('en').tiers[0]);
    for (const w of a) {
      expect(t1.has(w)).toBe(true);
      expect(w.length).toBeGreaterThanOrEqual(5);
      expect(w.length).toBeLessThanOrEqual(7);
    }
    // impossible range → widened, still returns the requested count
    expect(pickWords('vi', createRng('q'), {count: 5, minLen: 14, maxLen: 14, minTier: 1, maxTier: 1})).toHaveLength(5);
  });

  it('anagram lookups', () => {
    expect(isDictionaryWord('en', 'SILENT', [6], false)).toBe(true);
    expect(isDictionaryWord('en', 'LISTEN', [6], false)).toBe(true);
    expect(isDictionaryWord('en', 'TSILEN', [6], false)).toBe(false);
    expect(isDictionaryWord('vi', 'HỌCSINH', [3, 4], false)).toBe(true);
    expect(isDictionaryWord('vi', 'HOCSINH', [3, 4], true)).toBe(true);
    expect(isDictionaryWord('vi', 'HỌCSINH', [4, 3], false)).toBe(false);
  });

  it('text helpers', () => {
    expect(stripDiacritics('ĐIỆN BIÊN PHỦ')).toBe('DIEN BIEN PHU');
    expect(letters('BẠCH ĐẰNG')).toEqual(['B', 'Ạ', 'C', 'H', 'Đ', 'Ằ', 'N', 'G']);
    expect(syllableGroups('HAI BÀ TRƯNG')).toEqual([3, 2, 5]);
    expect(normalizeAnswer('bạch đằng', false)).toBe('BẠCHĐẰNG');
    expect(normalizeAnswer('bach dang', true)).toBe('BACHDANG');
    expect(normalizeAnswer('BẠCH ĐẰNG'.normalize('NFD'), false)).toBe('BẠCHĐẰNG');
  });
});
