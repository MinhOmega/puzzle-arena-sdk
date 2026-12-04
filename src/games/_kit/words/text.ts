// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Data-free text helpers for the word games. Safe to import from client chunks (no dictionary data): the
 * word-scramble View/public engine use these, while the dictionaries stay in `./index` (server / word-search).
 */

/** remove Vietnamese diacritics (Đ → D), keeps case */
export function stripDiacritics(s: string): string {
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/Đ/g, 'D').replace(/đ/g, 'd').normalize('NFC');
}

/** letters (graphemes) of a word without spaces; Vietnamese letters are single NFC code points */
export function letters(word: string): string[] {
  return Array.from(word.normalize('NFC')).filter((ch) => ch !== ' ' && ch !== '-');
}

/** letter counts per syllable/word, e.g. "BẠCH ĐẰNG" → [4, 4] */
export function syllableGroups(word: string): number[] {
  return word
    .normalize('NFC')
    .split(' ')
    .filter(Boolean)
    .map((s) => letters(s).length);
}

/** normalize for comparison: NFC, uppercase, no spaces, optionally no diacritics */
export function normalizeAnswer(s: string, ignoreDiacritics: boolean): string {
  const t = letters(s.normalize('NFC').toLocaleUpperCase('vi')).join('');
  return ignoreDiacritics ? stripDiacritics(t) : t;
}
