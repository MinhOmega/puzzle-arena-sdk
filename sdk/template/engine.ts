// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {z} from 'zod';
import type {GameEngine} from '../../shared/game-contract';
import {LEVEL_MAX, PRESET_LEVEL, clampLevel, levelT} from '../../shared/difficulty';

/**
 * "Về Chỗ" (Home Tiles) — the Puzzle Arena SDK example game. Original design, kept deliberately small.
 *
 * A rows×cols board holds the numbers 1..n out of place. A move swaps ANY two tiles. The goal is every number on
 * its home cell, in reading order ('rows') or snake order ('snake': odd rows run right → left).
 *
 * Why it makes a good template:
 *  - solvable BY CONSTRUCTION (docs/DIFFICULTY.md §3 strategy 1): the generator starts from the solved board and
 *    rotates values along disjoint cycles, so it never emits an unsolvable board and needs no search;
 *  - EXACT par: the minimum number of swaps that sorts a permutation is n − (number of cycles), counting fixed
 *    points as cycles of length 1. The generator picks the cycle structure, so par = `swaps` exactly;
 *  - the auto-solver is 6 lines (cycle sort), deterministic and O(n);
 *  - the difficulty dial (fromLevel / estimateSolveSec / analyze().score) shares one calibrated time model.
 *
 * Engine rules (docs/GAME-SDK.md §2): pure and deterministic. Only the provided `rng`, no Math.random/Date/DOM.
 * apply() never mutates and returns null for illegal moves. Everything is JSON-serialisable.
 */

export const MIN_SIDE = 3;
/** 8 columns on a 360 px phone ≈ 40 px per tile: above the 28 px minimum touch target */
export const MAX_SIDE = 8;
export const ORDERS = ['rows', 'snake'] as const;
export type Order = (typeof ORDERS)[number];

export const configSchema = z
  .object({
    rows: z.number().int().min(MIN_SIDE).max(MAX_SIDE),
    cols: z.number().int().min(MIN_SIDE).max(MAX_SIDE),
    /** minimum number of swaps that solves the board (exact par) */
    swaps: z.number().int().min(1).max(MAX_SIDE * MAX_SIDE - 1),
    /** home order: reading order, or snake (odd rows reversed) */
    order: z.enum(ORDERS),
    /** hint: tint each tile with the colour + symbol of its home row */
    rowColours: z.boolean(),
  })
  .superRefine((c, ctx) => {
    // cross-field validation lives in the schema, with a Vietnamese message for the admin form
    if (c.swaps > c.rows * c.cols - 1) {
      ctx.addIssue({code: 'custom', path: ['swaps'], message: `Số lần đổi tối đa là ${c.rows * c.cols - 1} (số ô − 1).`});
    }
  });
export type HomeConfig = z.infer<typeof configSchema>;

export const moveSchema = z.object({
  a: z.number().int().min(0).max(MAX_SIDE * MAX_SIDE - 1),
  b: z.number().int().min(0).max(MAX_SIDE * MAX_SIDE - 1),
});
export type HomeMove = z.infer<typeof moveSchema>;

export interface HomePuzzle {
  rows: number;
  cols: number;
  order: Order;
  rowColours: boolean;
  /** row-major cells; value v is the number v + 1 */
  tiles: number[];
  /** exact minimum number of swaps */
  par: number;
}

export interface HomeState {
  tiles: number[];
  moves: number;
}

// ------------------------------------------------------------------ geometry

const HOME_CACHE = new Map<string, readonly number[]>();

/** home[v] = the cell where value v belongs. Memoised per board shape (pure: same input → same table). */
export function homeTable(rows: number, cols: number, order: Order): readonly number[] {
  const key = `${rows}x${cols}/${order}`;
  let t = HOME_CACHE.get(key);
  if (!t) {
    const out: number[] = [];
    for (let v = 0; v < rows * cols; v++) {
      const r = Math.floor(v / cols), k = v % cols;
      const c = order === 'snake' && r % 2 === 1 ? cols - 1 - k : k;
      out.push(r * cols + c);
    }
    HOME_CACHE.set(key, (t = out));
  }
  return t;
}

/** home row of value v (used by the View for the row colour + symbol) */
export const homeRow = (v: number, cols: number) => Math.floor(v / cols);

export function tilesHome(tiles: readonly number[], home: readonly number[]): number {
  let n = 0;
  for (let p = 0; p < tiles.length; p++) if (home[tiles[p]!] === p) n++;
  return n;
}

// ------------------------------------------------------------------ difficulty model (docs/DIFFICULTY.md §9)

/**
 * Expected seconds of a typical player. Calibration (see DIFFICULTY.md): ~6 s to read the board, then each swap
 * costs a visual search that grows with the board, more with snake order and without the row-colour hint.
 */
function solveSec(rows: number, cols: number, swaps: number, order: Order, rowColours: boolean): number {
  const n = rows * cols;
  const perSwap = 1.6 + 0.08 * n + (order === 'snake' ? 0.8 : 0) + (rowColours ? 0 : 0.6);
  return 6 + Math.min(swaps, n - 1) * perSwap;
}

export function estimateSolveSec(c: HomeConfig): number {
  return Math.round(solveSec(c.rows, c.cols, c.swaps, c.order, c.rowColours) * 10) / 10;
}

/** dial anchors: the four presets sit exactly at PRESET_LEVEL; 150 = the largest board, fully scrambled */
const ANCHORS = [
  {level: 1, side: 3, swaps: 3},
  {level: PRESET_LEVEL.easy, side: 4, swaps: 10},
  {level: PRESET_LEVEL.medium, side: 5, swaps: 16},
  {level: PRESET_LEVEL.hard, side: 6, swaps: 24},
  {level: PRESET_LEVEL.expert, side: 7, swaps: 36},
  {level: LEVEL_MAX, side: MAX_SIDE, swaps: MAX_SIDE * MAX_SIDE - 1},
] as const;
/** snake order from halfway between medium and hard; the colour hint goes away halfway between hard and expert */
const SNAKE_FROM = 53;
const NO_HINT_FROM = 78;

export function fromLevel(level: number): HomeConfig {
  const L = clampLevel(level);
  let i = 0;
  while (i < ANCHORS.length - 2 && L > ANCHORS[i + 1]!.level) i++;
  const a = ANCHORS[i]!, b = ANCHORS[i + 1]!;
  const t = levelT(L, a.level, b.level);
  const side = Math.round(a.side + (b.side - a.side) * t);
  const swaps = Math.min(side * side - 1, Math.round(a.swaps + (b.swaps - a.swaps) * t));
  return {rows: side, cols: side, swaps, order: L >= SNAKE_FROM ? 'snake' : 'rows', rowColours: L < NO_HINT_FROM};
}

let DIAL_SECONDS: number[] | null = null;

/** inverse of the dial curve: the level whose fromLevel config takes `sec` seconds (score for analyze()) */
export function levelForSeconds(sec: number): number {
  const tab = (DIAL_SECONDS ??= Array.from({length: LEVEL_MAX}, (_, i) => estimateSolveSec(fromLevel(i + 1))));
  let lo = 0;
  while (lo < tab.length && tab[lo]! < sec) lo++;
  if (lo >= tab.length) return LEVEL_MAX;
  let hi = lo;
  while (hi + 1 < tab.length && tab[hi + 1] === tab[lo]) hi++;
  return Math.round((lo + hi) / 2) + 1; // middle of a plateau of equal estimates
}

// ------------------------------------------------------------------ engine

export const engine: GameEngine<HomeConfig, HomePuzzle, HomeState, HomeMove> = {
  id: 'example--home-tiles',
  version: 1,
  configSchema,
  moveSchema,
  presets: {
    easy: {rows: 4, cols: 4, swaps: 10, order: 'rows', rowColours: true},
    medium: {rows: 5, cols: 5, swaps: 16, order: 'rows', rowColours: true},
    hard: {rows: 6, cols: 6, swaps: 24, order: 'snake', rowColours: true},
    expert: {rows: 7, cols: 7, swaps: 36, order: 'snake', rowColours: false},
  },

  generate(config, rng) {
    const {rows, cols, order, rowColours} = config;
    const n = rows * cols;
    const k = Math.min(config.swaps, n - 1);
    const home = homeTable(rows, cols, order);
    const tiles = new Array<number>(n);
    for (let v = 0; v < n; v++) tiles[home[v]!] = v;
    // k swaps = c disjoint cycles whose lengths sum to k + c (each cycle of length m costs m − 1 swaps).
    // Vary the cycle count for less pattern (docs/DIFFICULTY.md §6); k + c ≤ n cells must fit on the board.
    const cycles = rng.int(1, Math.max(1, Math.min(n - k, Math.ceil(k / 2))));
    const cuts = rng
      .shuffle(Array.from({length: k - 1}, (_, i) => i + 1))
      .slice(0, cycles - 1)
      .sort((x, y) => x - y);
    const bounds = [0, ...cuts, k];
    const cells = rng.shuffle(Array.from({length: n}, (_, i) => i)).slice(0, k + cycles);
    let at = 0;
    for (let j = 1; j < bounds.length; j++) {
      const len = bounds[j]! - bounds[j - 1]! + 1;
      const cyc = cells.slice(at, at + len);
      at += len;
      const first = tiles[cyc[0]!]!;
      for (let q = 0; q < len - 1; q++) tiles[cyc[q]!] = tiles[cyc[q + 1]!]!;
      tiles[cyc[len - 1]!] = first;
    }
    return {rows, cols, order, rowColours, tiles, par: k};
  },

  init: (puzzle) => ({tiles: puzzle.tiles.slice(), moves: 0}),

  apply(state, move, {puzzle}) {
    const n = state.tiles.length;
    if (move.a === move.b || move.a >= n || move.b >= n) return null;
    const home = homeTable(puzzle.rows, puzzle.cols, puzzle.order);
    if (tilesHome(state.tiles, home) === n) return null; // already solved
    const tiles = state.tiles.slice();
    [tiles[move.a], tiles[move.b]] = [tiles[move.b]!, tiles[move.a]!];
    return {tiles, moves: state.moves + 1};
  },

  status(state, {puzzle}) {
    const home = homeTable(puzzle.rows, puzzle.cols, puzzle.order);
    const n = state.tiles.length;
    const now = tilesHome(state.tiles, home);
    const start = tilesHome(puzzle.tiles, home);
    const done = now === n;
    return {
      done,
      failed: false,
      progress: done ? 1 : Math.max(0, Math.min(0.99, (now - start) / Math.max(1, n - start))),
      score: now,
    };
  },

  /** cycle sort: each swap sends one tile straight home, so the move count is exactly par (optimal) */
  solve(puzzle) {
    const home = homeTable(puzzle.rows, puzzle.cols, puzzle.order);
    const t = puzzle.tiles.slice();
    const moves: HomeMove[] = [];
    for (let p = 0; p < t.length; p++) {
      while (home[t[p]!] !== p) {
        const q = home[t[p]!]!;
        moves.push({a: p, b: q});
        [t[p], t[q]] = [t[q]!, t[p]!];
      }
    }
    return moves;
  },

  fromLevel,
  estimateSolveSec,

  analyze(puzzle) {
    const sec = solveSec(puzzle.rows, puzzle.cols, puzzle.par, puzzle.order, puzzle.rowColours);
    return {
      par: puzzle.par,
      exact: true,
      score: levelForSeconds(sec),
      metrics: {
        'Số lần đổi tối thiểu': puzzle.par,
        'Bàn': `${puzzle.rows}×${puzzle.cols}`,
        'Thứ tự': puzzle.order === 'snake' ? 'rắn lượn' : 'theo hàng',
        'Tô màu theo hàng': puzzle.rowColours ? 'có' : 'không',
      },
    };
  },
};
