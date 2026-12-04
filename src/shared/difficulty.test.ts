// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {describe, expect, it} from 'vitest';
import {LEVEL_MAX, LEVEL_TIERS, PRESET_LEVEL, clampLevel, levelT, levelTier, levelToDifficulty, planTimeLimit} from './difficulty';

describe('difficulty dial', () => {
  it('clamps to 1..150', () => {
    expect(clampLevel(0)).toBe(1);
    expect(clampLevel(151)).toBe(150);
    expect(clampLevel(42.4)).toBe(42);
    expect(clampLevel(Number.NaN)).toBe(PRESET_LEVEL.medium);
  });

  it('tiers: >100 is Siêu khó, buffers are ≥ 50 % and never decrease', () => {
    expect(levelTier(100).label).toBe('Chuyên gia');
    expect(levelTier(101).label).toBe('Siêu khó');
    expect(levelTier(LEVEL_MAX).label).toBe('Siêu khó');
    let prev = 0;
    for (const t of LEVEL_TIERS) {
      expect(t.bufferPct).toBeGreaterThanOrEqual(50);
      expect(t.bufferPct).toBeGreaterThanOrEqual(prev);
      prev = t.bufferPct;
    }
  });

  it('presets round-trip through their levels', () => {
    for (const [d, at] of Object.entries(PRESET_LEVEL)) expect(levelToDifficulty(at)).toBe(d);
  });

  it('time limit = estimate × (1 + buffer), rounded up to 15 s, clamped', () => {
    expect(planTimeLimit(100, 10)).toMatchObject({bufferPct: 50, timeLimitSec: 150, capped: false});
    expect(planTimeLimit(100, 60)).toMatchObject({bufferPct: 75, timeLimitSec: 180});
    expect(planTimeLimit(100, 120)).toMatchObject({bufferPct: 150, timeLimitSec: 255});
    expect(planTimeLimit(100, 90)).toMatchObject({bufferPct: 100, timeLimitSec: 210});
    expect(planTimeLimit(100, 60, 0).timeLimitSec).toBe(105);
    expect(planTimeLimit(3, 1).timeLimitSec).toBe(15);
    expect(planTimeLimit(3000, 150)).toMatchObject({timeLimitSec: 3600, capped: true});
  });

  it('levelT interpolates inside a span', () => {
    expect(levelT(1, 1, 100)).toBe(0);
    expect(levelT(100, 1, 100)).toBe(1);
    expect(levelT(150, 1, 100)).toBe(1);
    expect(levelT(125, 100, 150)).toBeCloseTo(0.5);
  });
});
