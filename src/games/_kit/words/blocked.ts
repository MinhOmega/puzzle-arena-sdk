// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Blocklist predicate used by tests (the generated lists are already filtered at build time; tests re-check
 * the dictionaries and generated puzzles against the same lists).
 */
import {EN_BLOCK_ROOTS, EN_BLOCK_WORDS, VI_BLOCK_PHRASES, VI_BLOCK_SYLLABLES} from './data/blocklist';

const enWords = new Set(EN_BLOCK_WORDS.split('\n').map((w) => w.toUpperCase()));
const enRoots = EN_BLOCK_ROOTS.split('\n').map((w) => w.toUpperCase());
const viSyl = new Set(VI_BLOCK_SYLLABLES.split('\n').map((w) => w.toLocaleUpperCase('vi')));
const viPhrases = VI_BLOCK_PHRASES.split('\n').map((w) => w.toLocaleUpperCase('vi'));

/** true when a word must never be shown */
export function isBlocked(word: string): boolean {
  const w = word.toLocaleUpperCase('vi');
  if (enWords.has(w) || enRoots.some((r) => w.includes(r))) return true;
  if (w.split(' ').some((s) => viSyl.has(s))) return true;
  return viPhrases.some((p) => ` ${w} `.includes(` ${p} `));
}
