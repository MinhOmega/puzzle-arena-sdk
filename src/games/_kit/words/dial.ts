// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Difficulty-dial helpers for the word games (docs/DIFFICULTY.md §9, src/shared/difficulty.ts). Data-free.
 *
 * Knobs are given as values at the anchor levels 1 · easy 15 · medium 40 · hard 65 · expert 90 · 150 and
 * interpolated piecewise-linearly, so `fromLevel(PRESET_LEVEL[d])` hits the preset exactly and monotone anchor
 * values give a monotone config.
 */
import {LEVEL_MAX, LEVEL_MIN, PRESET_LEVEL, clampLevel} from '../../../shared/difficulty';

export const DIAL_AT = [LEVEL_MIN, PRESET_LEVEL.easy, PRESET_LEVEL.medium, PRESET_LEVEL.hard, PRESET_LEVEL.expert, LEVEL_MAX] as const;
/** knob values at DIAL_AT */
export type Anchors = readonly [number, number, number, number, number, number];

/** piecewise-linear value of a knob at `level`, rounded to an integer */
export function dialValue(level: number, v: Anchors): number {
  const l = clampLevel(level);
  for (let i = 0; i < DIAL_AT.length - 1; i++) {
    const a = DIAL_AT[i]!, b = DIAL_AT[i + 1]!;
    if (l <= b) return Math.round(v[i]! + ((l - a) / (b - a)) * (v[i + 1]! - v[i]!));
  }
  return v[v.length - 1]!;
}

/**
 * Inverse of a non-decreasing `estimate(level)` curve: the dial level whose expected solve time matches `sec`
 * (fractional, clamped to 1..150). Integer knobs make the curve a staircase, so each plateau maps to its middle
 * level and the inverse interpolates between plateau centres. Used to put `analyze().score` on the dial scale.
 */
export function levelForEstimate(sec: number, table: readonly number[]): number {
  const pts: [number, number][] = []; // [estimate, level]
  for (let i = 0; i < table.length; ) {
    let j = i;
    while (j + 1 < table.length && table[j + 1] === table[i]) j++;
    pts.push([table[i]!, LEVEL_MIN + (i + j) / 2]);
    i = j + 1;
  }
  if (!(sec > pts[0]![0])) return sec === pts[0]![0] ? pts[0]![1] : LEVEL_MIN;
  for (let k = 1; k < pts.length; k++) {
    const [e1, l1] = pts[k]!;
    if (sec <= e1) {
      const [e0, l0] = pts[k - 1]!;
      return l0 + ((sec - e0) / (e1 - e0)) * (l1 - l0);
    }
  }
  return LEVEL_MAX;
}

/** estimate per level 1..150 (index 0 = level 1), computed once per engine */
export function estimateTable(estimate: (level: number) => number): number[] {
  const out: number[] = [];
  for (let l = LEVEL_MIN; l <= LEVEL_MAX; l++) out.push(estimate(l));
  return out;
}
