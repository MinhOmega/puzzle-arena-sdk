// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * TEST-ONLY shared suite for the difficulty dial (docs/DIFFICULTY.md §9), used by the onet / word-scramble /
 * word-search engine tests. Not imported by any runtime code.
 */
import {describe, expect, it} from 'vitest';
import type {GameEngine} from '../../../shared/game-contract';
import {DIFFICULTIES, replay} from '../../../shared/game-contract';
import {LEVEL_MAX, LEVEL_MIN, PRESET_LEVEL, planTimeLimit} from '../../../shared/difficulty';
import {createRng} from '../../../shared/rng';

const STRICT_PERF = process.env.PERF === '1';
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

export interface DialSuiteOptions<C> {
  /** extra config variants to check calibration on (e.g. the other language); identity by default */
  variants?: {name: string; map: (c: C) => C}[];
  /** seeds per level for the score medians */
  seeds?: number;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function dialSuite<C>(engine: GameEngine<C, any, any, any>, opts: DialSuiteOptions<C> = {}) {
  const fromLevel = engine.fromLevel!;
  const estimate = engine.estimateSolveSec!;
  const seeds = opts.seeds ?? 9;
  const variants = opts.variants ?? [{name: 'default', map: (c: C) => c}];

  describe(`difficulty dial (${engine.id})`, () => {
    it('fromLevel(L) is a valid, deterministic config for every L in 1..150', () => {
      for (let l = LEVEL_MIN; l <= LEVEL_MAX; l++) {
        const c = fromLevel(l);
        const parsed = engine.configSchema.safeParse(c);
        expect(parsed.success, `L${l}: ${JSON.stringify(c)}`).toBe(true);
        expect(parsed.data).toEqual(c); // every field explicit
        expect(fromLevel(l)).toEqual(c);
      }
    });

    it('preset anchors: fromLevel(PRESET_LEVEL[d]) is the preset', () => {
      for (const d of DIFFICULTIES) expect(fromLevel(PRESET_LEVEL[d]), d).toEqual(engine.presets[d]);
    });

    it('estimateSolveSec: non-decreasing along the dial; easy 30–60 s, expert 180–300 s; level 150 not capped', () => {
      let prev = 0;
      for (let l = LEVEL_MIN; l <= LEVEL_MAX; l++) {
        const e = estimate(fromLevel(l));
        expect(e, `L${l}`).toBeGreaterThanOrEqual(prev);
        prev = e;
      }
      const easy = estimate(engine.presets.easy), expert = estimate(engine.presets.expert);
      expect(easy).toBeGreaterThanOrEqual(30);
      expect(easy).toBeLessThanOrEqual(60);
      expect(expert).toBeGreaterThanOrEqual(180);
      expect(expert).toBeLessThanOrEqual(300);
      expect(planTimeLimit(estimate(fromLevel(LEVEL_MAX)), LEVEL_MAX).capped).toBe(false);
      for (const v of variants) {
        let p = 0;
        for (let l = LEVEL_MIN; l <= LEVEL_MAX; l++) {
          const e = estimate(v.map(fromLevel(l)));
          expect(e, `${v.name} L${l}`).toBeGreaterThanOrEqual(p);
          p = e;
        }
      }
      console.log(`[dial] ${engine.id} estimate: ${[1, 15, 40, 65, 90, 120, 150].map((l) => `L${l}=${estimate(fromLevel(l))}s`).join(' ')}`);
    });

    it('analyze().score lands within ±15 of L (median over seeds) and grows along the dial', () => {
      for (const v of variants) {
        const at = (l: number) => {
          const c = v.map(fromLevel(l));
          const scores: number[] = [];
          for (let s = 0; s < seeds; s++) scores.push(engine.analyze!(engine.generate(c, createRng(`dial-${l}-${s}`)), c).score!);
          return median(scores);
        };
        const marks = [1, 15, 40, 65, 90, 120, 150];
        const meds = marks.map(at);
        console.log(`[dial] ${engine.id} ${v.name} score medians: ${marks.map((l, i) => `L${l}=${meds[i]}`).join(' ')}`);
        marks.forEach((l, i) => expect(Math.abs(meds[i]! - l), `${v.name} L${l}: median ${meds[i]}`).toBeLessThanOrEqual(15));
        let prev = -Infinity;
        for (let l = 1; l <= LEVEL_MAX; l += 10) {
          const m = at(Math.min(l, LEVEL_MAX));
          expect(m, `${v.name} L${l}`).toBeGreaterThanOrEqual(prev - 5);
          prev = Math.max(prev, m);
        }
      }
    }, 120_000);

    it('solvable along the dial: solve() replays to done (L ∈ {1, 25, …, 150} × 3 seeds)', () => {
      const times: number[] = [];
      for (const l of [1, 25, 50, 75, 100, 125, 150])
        for (const v of variants)
          for (let s = 0; s < 3; s++) {
            const c = v.map(fromLevel(l));
            const t0 = performance.now();
            const puzzle = engine.generate(c, createRng(`dial-solve-${l}-${s}`));
            engine.analyze?.(puzzle, c);
            const copy = JSON.parse(JSON.stringify(puzzle));
            const moves = engine.solve!(copy, c);
            times.push(performance.now() - t0);
            expect(moves, `${v.name} L${l} seed ${s}`).not.toBeNull();
            const {state, invalidAt} = replay(engine, c, copy, moves!);
            expect(invalidAt).toBeNull();
            expect(engine.status(state, {config: c, puzzle: copy}).done).toBe(true);
          }
      times.sort((a, b) => a - b);
      const p95 = times[Math.floor(times.length * 0.95)]!;
      console.log(`[perf] ${engine.id} dial generate+analyze+solve p95 ${p95.toFixed(1)} ms, max ${times.at(-1)!.toFixed(1)} ms`);
      // §5: p95 at 3× (strict with PERF=1); max only logged unless PERF=1 (budget: generate+analyze 200 ms + solve)
      expect(p95).toBeLessThan(STRICT_PERF ? 250 : 750);
      if (STRICT_PERF) expect(times.at(-1)!).toBeLessThan(2000);
    }, 120_000);
  });
}
