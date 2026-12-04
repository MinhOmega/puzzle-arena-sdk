// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {describe, expect, it} from 'vitest';
import {createRng} from '../../shared/rng';
import {DIFFICULTIES, replay} from '../../shared/game-contract';
import {PRESET_LEVEL, planTimeLimit} from '../../shared/difficulty';
import {engine, fromLevel, homeTable, type HomeConfig, type HomePuzzle} from './engine';

/**
 * Game-specific tests. `npm run game:check` already runs the generic contract checks (determinism, solve replay,
 * no mutation, dial, perf); keep here what only this game knows: exact par, cycle construction, its own rules.
 */
const gen = (c: HomeConfig, seed: string): HomePuzzle => engine.generate(engine.configSchema.parse(c), createRng(seed));

describe('example--home-tiles', () => {
  it.each(DIFFICULTIES)('preset %s: deterministic, solvable, solve() is optimal (= par)', (d) => {
    const config = engine.presets[d];
    for (let i = 0; i < 20; i++) {
      const p = gen(config, `t-${d}-${i}`);
      expect(gen(config, `t-${d}-${i}`)).toEqual(p);
      const moves = engine.solve!(p, config)!;
      expect(moves.length).toBe(p.par);
      expect(p.par).toBe(config.swaps);
      const {state, invalidAt} = replay(engine, config, p, moves);
      expect(invalidAt).toBeNull();
      expect(engine.status(state, {config, puzzle: p}).done).toBe(true);
    }
  });

  it('tiles are a permutation of 0..n-1 and the start is never solved', () => {
    for (let i = 0; i < 200; i++) {
      const r = createRng(`perm-${i}`);
      const rows = r.int(3, 8), cols = r.int(3, 8);
      const config: HomeConfig = {rows, cols, swaps: r.int(1, rows * cols - 1), order: r.bool() ? 'snake' : 'rows', rowColours: r.bool()};
      const p = gen(config, `perm-${i}`);
      expect([...p.tiles].sort((a, b) => a - b)).toEqual([...Array(rows * cols).keys()]);
      expect(engine.status(engine.init(p, config), {config, puzzle: p}).done).toBe(false);
      expect(engine.solve!(p, config)!.length).toBe(config.swaps);
    }
  });

  it('illegal moves return null and apply() never mutates', () => {
    const config = engine.presets.easy;
    const p = gen(config, 'illegal');
    const ctx = {config, puzzle: p};
    const s = engine.init(p, config);
    const before = JSON.stringify(s);
    expect(engine.apply(s, {a: 3, b: 3}, ctx)).toBeNull();
    expect(engine.apply(s, {a: 0, b: 16}, ctx)).toBeNull();
    expect(engine.apply(s, {a: 0, b: 1}, ctx)).not.toBeNull();
    expect(JSON.stringify(s)).toBe(before);
    const {state} = replay(engine, config, p, engine.solve!(p, config)!);
    expect(engine.apply(state, {a: 0, b: 1}, ctx)).toBeNull(); // nothing after the win
  });

  it('snake order reverses odd rows', () => {
    expect(homeTable(3, 3, 'snake')).toEqual([0, 1, 2, 5, 4, 3, 6, 7, 8]);
  });

  it('dial: anchors, monotone estimate, calibration, score within ±15', () => {
    for (const d of DIFFICULTIES) expect(fromLevel(PRESET_LEVEL[d])).toEqual(engine.presets[d]);
    let prev = 0;
    for (let L = 1; L <= 150; L++) {
      const c = fromLevel(L);
      expect(engine.configSchema.safeParse(c).success).toBe(true);
      const est = engine.estimateSolveSec!(c);
      expect(est).toBeGreaterThanOrEqual(prev);
      prev = est;
    }
    expect(engine.estimateSolveSec!(engine.presets.easy)).toBeGreaterThanOrEqual(30);
    expect(engine.estimateSolveSec!(engine.presets.easy)).toBeLessThanOrEqual(60);
    expect(engine.estimateSolveSec!(engine.presets.expert)).toBeGreaterThanOrEqual(180);
    expect(engine.estimateSolveSec!(engine.presets.expert)).toBeLessThanOrEqual(300);
    expect(planTimeLimit(engine.estimateSolveSec!(fromLevel(150)), 150).capped).toBe(false);
    for (const L of [1, 15, 40, 65, 90, 120, 150]) {
      const score = engine.analyze!(gen(fromLevel(L), `dial-${L}`), fromLevel(L)).score!;
      expect(Math.abs(score - L)).toBeLessThanOrEqual(15);
    }
  });
});
