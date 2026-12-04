<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Về Chỗ (Home Tiles): difficulty

SDK example game. Original design: a board of numbered tiles, any two tiles can be swapped, every number must go
back to its home cell (reading order or snake order).

## What makes it harder
- **Scramble depth (`swaps`)**: the minimum number of swaps. Each swap is one search + one decision, so solve time
  grows linearly with it.
- **Board size (`rows`, `cols`)**: the visual search for "where does this number go" and "which tile belongs here"
  grows with the number of tiles.
- **Snake order**: odd rows run right → left, so the home of a number has to be computed, not read.
- **No row colours**: without the coloured band + symbol, the player loses the row hint.

## Solvability and par
- A permutation with `c` cycles (fixed points count as cycles of length 1) needs exactly `n − c` swaps, and cycle
  sort reaches that bound. See [Cyclic permutation](https://en.wikipedia.org/wiki/Cyclic_permutation) and
  [Cycle sort](https://en.wikipedia.org/wiki/Cycle_sort).
- The generator starts from the solved board and rotates values along disjoint cycles whose lengths add up to
  `swaps + cycles`. The puzzle is solvable by construction and `par = swaps` exactly. The cycle count is random
  (seeded), so boards with the same `swaps` look different.
- `solve()` is cycle sort: every swap sends one tile home. It returns exactly `par` moves.

## Dial and calibration (§9)
- Time model: `6 s + swaps × (1.6 + 0.08·n + 0.8·snake + 0.6·noHint)` seconds. This is a first estimate, not yet
  measured with real players. A real game must re-measure it in the playground and document the numbers here.
  - easy (4×4, 10 swaps, rows, colours): 34.8 s
  - expert (7×7, 36 swaps, snake, no colours): 255.1 s
  - level 150 (8×8, 63 swaps): 517.6 s. With the Siêu khó buffer (+100 %) that is 1 035 s, under the 3 600 s cap.
- `fromLevel` interpolates side and swaps between the presets (levels 15/40/65/90) and level 1 (3×3, 3 swaps) /
  150 (8×8, 63 swaps). Snake order switches on at level 53 and the colour hint goes away at level 78.
- `analyze().score` inverts the same time model: it returns the level whose `fromLevel` config has the same
  expected time. Generated puzzles therefore land on their level, and a hand-edited config gets a meaningful score.

## Performance
Generation is O(n) with no search (n ≤ 64): well under 1 ms. `apply()` copies one array of ≤ 64 numbers.
