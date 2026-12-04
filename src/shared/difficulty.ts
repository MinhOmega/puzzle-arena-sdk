// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * DIFFICULTY DIAL (owner, 2026-12-04): one "độ khó ước tính" number per round, 1..150, that the admin drags; the game
 * turns it into a full config (`engine.fromLevel`) and the platform derives the time limit from the game's expected
 * solve time (`engine.estimateSolveSec`) plus a safety buffer that grows with the level.
 *
 *   1..100   normal scale (the four presets sit at PRESET_LEVEL)
 *   101..150 "Siêu khó": beyond expert, up to the configSchema bounds (still always solvable)
 *
 * Pure and shared by client (RoomBuilder) and tests. See docs/DIFFICULTY.md §9.
 */
import type {Difficulty} from './game-contract';

export const LEVEL_MIN = 1;
export const LEVEL_MAX = 150;
/** above this the level is "Siêu khó" */
export const LEVEL_SUPER = 100;

/** where the four quick-fill presets sit on the dial: fromLevel(PRESET_LEVEL[d]) ≈ presets[d] */
export const PRESET_LEVEL: Record<Difficulty, number> = {easy: 15, medium: 40, hard: 65, expert: 90};

export interface LevelTier {
  /** inclusive upper bound of the tier */
  max: number;
  label: string;
  /** default safety buffer on top of the expected solve time, in % (owner: at least 50 %, more for harder tiers,
   *  because solve times spread more as puzzles get harder and the estimates are design targets until calibrated
   *  against real finish times) */
  bufferPct: number;
}

export const LEVEL_TIERS: readonly LevelTier[] = [
  {max: 25, label: 'Dễ', bufferPct: 50},
  {max: 50, label: 'Vừa', bufferPct: 60},
  {max: 75, label: 'Khó', bufferPct: 75},
  {max: 100, label: 'Chuyên gia', bufferPct: 100},
  {max: LEVEL_MAX, label: 'Siêu khó', bufferPct: 150},
];

export const BUFFER_PCT_MIN = 0;
export const BUFFER_PCT_MAX = 300;
/** the round time limit bounds of RoundConfigSchema */
export const TIME_LIMIT_MIN = 15;
export const TIME_LIMIT_MAX = 3600;
const TIME_STEP = 15;

export function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return PRESET_LEVEL.medium;
  return Math.min(LEVEL_MAX, Math.max(LEVEL_MIN, Math.round(level)));
}

export function levelTier(level: number): LevelTier {
  const l = clampLevel(level);
  return LEVEL_TIERS.find((t) => l <= t.max) ?? LEVEL_TIERS[LEVEL_TIERS.length - 1]!;
}

/** nearest preset name for a level (for the old `difficulty` field and the preset radio) */
export function levelToDifficulty(level: number): Difficulty {
  const l = clampLevel(level);
  let best: Difficulty = 'medium';
  let bestDist = Infinity;
  for (const [d, at] of Object.entries(PRESET_LEVEL) as [Difficulty, number][]) {
    const dist = Math.abs(at - l);
    if (dist < bestDist) [best, bestDist] = [d, dist];
  }
  return best;
}

/** position of a level inside [0, 1] over a span, for engines that interpolate parameters */
export function levelT(level: number, from: number, to: number): number {
  if (to <= from) return 1;
  return Math.min(1, Math.max(0, (clampLevel(level) - from) / (to - from)));
}

export interface TimeLimitPlan {
  /** expected solve time of a typical player (engine.estimateSolveSec), seconds */
  estimateSec: number;
  bufferPct: number;
  /** estimate × (1 + buffer), rounded UP to 15 s and clamped to the round bounds */
  timeLimitSec: number;
  /** true when the 3600 s cap cut the buffered time (the admin should lower the level or accept less buffer) */
  capped: boolean;
}

/** time limit for a level: expected solve time plus the tier buffer (or an explicit buffer). */
export function planTimeLimit(estimateSec: number, level: number, bufferPct?: number | null): TimeLimitPlan {
  const est = Number.isFinite(estimateSec) && estimateSec > 0 ? estimateSec : TIME_LIMIT_MIN;
  const pct = Math.min(BUFFER_PCT_MAX, Math.max(BUFFER_PCT_MIN, Math.round(bufferPct ?? levelTier(level).bufferPct)));
  const raw = Math.ceil((est * (1 + pct / 100)) / TIME_STEP) * TIME_STEP;
  const timeLimitSec = Math.min(TIME_LIMIT_MAX, Math.max(TIME_LIMIT_MIN, raw));
  return {estimateSec: Math.round(est), bufferPct: pct, timeLimitSec, capped: raw > TIME_LIMIT_MAX};
}
