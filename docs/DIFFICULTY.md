<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Dynamic difficulty: rules for every game

Owner direction (2026-12-04): games must scale far beyond the 4 presets. `easy|medium|hard|expert` are only
quick-fill examples. The admin can set the real parameters freely (N×M boards, N pieces, N colours, speeds...),
and generation must stay **algorithmic and always solvable** however hard it gets. Make the games harder, and
research how each classic game scales difficulty.

## 1. Research first (per game, short)
Write `src/games/<id>/DIFFICULTY.md`, about 1 page, with sources linked:
- how the game is made harder in practice and in the literature;
- which knobs actually change difficulty;
- how solvability is guaranteed when generating.

Some examples to start from:
- Rush Hour: hardest-configuration searches via BFS from the goal states / reverse search.
- Sokoban: reverse "pull" generation plus a solver with deadlock detection.
- Flow Free: unique-solution generation.
- Lights Out: null-space / Z_k linear algebra.
- Sort puzzles: reverse moves plus an A* or IDA* solver.
- Onet: reverse-removal generation and limited shuffles.
- Memory and Simon: span, speed, distractors.
- Tetris: guideline gravity curve, garbage, randomizers.
- 2048: spawn policy and expectimax bot win rate.

Then implement what is worth it.

## 2. Config = continuous parameters
- `configSchema` exposes the real knobs with generous but SAFE bounds, e.g.:
  - memory-match rows×cols up to 8×8 (cols×rows must be even, or validated by the schema);
  - jigsaw rows×cols up to 10×10;
  - onet rows×cols up to 12×16.
- `meta.configFields` exposes them all (Vietnamese labels and help). Presets are just points in this space.
- Cross-field validation goes in the zod schema (`.superRefine`), with clear Vietnamese error messages.
- Every combination inside the bounds must generate.

## 3. Solvability is a guarantee, not a hope
Allowed strategies, in order of preference:
1. Construct backwards from a solved state (reverse moves or pulls, reverse removal), so the puzzle is solvable by
   construction.
2. Generate, then verify with a solver under a node budget; reroll on failure (deterministic: use the same `rng`
   stream).
3. If a budget is exhausted, fall back to a construction that is solvable by design, possibly slightly easier.
   Never emit an unverified puzzle.

Games where "solvable" means "a winning strategy exists" (Tetris target lines, 2048 target, Block Fit score):
- calibrate the target with a simple bot over many seeds;
- make sure the configured target is reachable by that bot at a meaningful rate;
- document the measured win rate in DIFFICULTY.md.

### Auto-solver (`engine.solve`), required for every game (owner, 2026-12-04)
- `solve(puzzle, config)` returns a move list; replayed with `apply` from `init` it must reach `done` (contract in
  game-contract.ts). This is the executable proof that the puzzle has a solution.
- `registry.test.ts` checks every preset × 5 seeds for all games. Each game's `engine.test.ts` must also check
  ~200 random in-bounds configs (the existing property test): `solve()` non-null and the replay finishes.
- Strategy games (Tetris lines, 2048 target, Block Fit score, Tower height, reaction games): the solver is the bot
  on the seeded sequence. The generator must guarantee that this bot reaches the target for that seed (verify at
  generation and lower/adjust the target, or reroll deterministically). Never emit a puzzle the bot cannot finish.
- Budget: deterministic node budget, well under 2 s at the upper bounds (`PERF=1` strict).
- The playground and the admin preview show a "Tự giải" button that animates the solution.

## 4. Difficulty must be measurable
- Implement `engine.analyze(puzzle, config) → {par, exact, score, metrics}` (contract in game-contract.ts).
- The admin preview and the playground show it.
- Use difficulty targets rather than just size: generate several candidates (bounded) and keep the one closest to
  the requested target, e.g. a `minPar` / `targetPar` field where it makes sense.
- Tests: across many seeds, par/score increases monotonically from easy → expert presets.

## 5. Performance budget
- `generate()` plus `analyze()`: p95 < 50 ms, worst case < 200 ms for ANY in-bounds config, on a phone-class CPU.
- Measure it in tests at the upper bounds.
- Secret-mode games generate one puzzle per player on the server (5 000 per round), so they must be cheaper:
  < 5 ms each.
- Stay deterministic: only the provided `rng`, no `Math.random`, no Date.
- Tests and the deploy gate: `npm run ci` runs on a small Workers Builds runner, and locally the machine is loaded
  by parallel agents.
  - Normal runs assert wall-clock **p95/median** against **3×** these budgets and `console.log` the measured numbers.
    Single-sample **max** values are spike-prone under load: assert max only with `PERF=1` (log it otherwise).
  - The strict budgets are asserted only with `PERF=1`.
  - Bot-calibration tests are seeded; heavy ones are gated behind `CALIBRATE=1`.
  - Correctness must never depend on the clock: use deterministic node/op budgets inside generators and solvers.

## 6. More randomness, less pattern
Avoid generators whose outputs look alike. Vary the following within the config:
- layout;
- shape mix;
- colour/symbol assignment;
- symmetry.
Seeded, of course.

## 7. Views scale
- Boards must stay usable at the upper bounds on a 360×640 phone.
  - The minimum touch target is about 28 px. If the bounds make that impossible, cap the bounds or add pan/zoom,
    and document it.
- Test the upper bound in the playground.

## 8. Deliverables per game
- DIFFICULTY.md (research and decisions).
- New schema, fields, presets and generator.
- `analyze`.
- `solve` (auto-solver) + solvability tests.
- Tests:
  - determinism;
  - all presets plus random in-bounds configs (property test, about 200 random configs) generate solvable puzzles
    within budget;
  - monotonic difficulty;
  - no mutation.
- Bump `version`.
- Screenshots of the smallest and largest configs on phone and desktop.

## 9. Difficulty dial 1..150 (owner, 2026-12-04)
The admin drags one "Độ khó ước tính" slider per round. The game turns the level into a full config, and the
platform derives the time limit. Scale, tiers and buffers live in `src/shared/difficulty.ts`; contract in
`GameEngine.fromLevel` / `estimateSolveSec` (game-contract.ts).

| Level | Tier | Default time buffer |
|---|---|---|
| 1–25 | Dễ | +50 % |
| 26–50 | Vừa | +60 % |
| 51–75 | Khó | +75 % |
| 76–100 | Chuyên gia | +100 % |
| 101–150 | Siêu khó | +150 % |

Time limit = `estimateSolveSec(config) × (1 + buffer)`, rounded up to 15 s, clamped to 15..3600 s
(`planTimeLimit`). The admin may override the buffer per round.

### Per game deliverables
- `fromLevel(level)`: pure, deterministic, monotone, always passes `configSchema`.
  - Anchor it on the presets: `fromLevel(PRESET_LEVEL[d])` must be the preset or very close to it
    (easy 15, medium 40, hard 65, expert 90).
  - Interpolate between anchors (helper `levelT`).
  - 1..15 eases below the easy preset.
  - 91..150 ramps towards the schema bounds. 150 = the hardest config you are still sure is solvable and fair, and
    generates within the perf budget (§5). Raise schema bounds only if the current ones cannot express "siêu khó"
    (then bump `version`).
  - Mix several knobs (size, colours, hidden info, move cap, speed...) instead of pushing one to the extreme.
- `estimateSolveSec(config)`: the expected time of a TYPICAL player.
  - Calibrate it from par/moves and the per-move or per-action time you measured, or from the game's pace for
    time-driven games (Tetris lines, 2048 target, whack/tower duration, sequence length...).
  - Easy preset ≈ 30–60 s, expert ≈ 180–300 s. Level 150 × 2.5 (Siêu khó buffer +150 %) should stay ≤ 3600 s, i.e. estimate(fromLevel(150)) ≤ 1440 s.
  - Document the calibration in the game's DIFFICULTY.md.
- `analyze().score` on the same scale, so a hand-edited config shows a meaningful "Độ khó ước tính":
  - `analyze(generate(fromLevel(L))).score` should land within ±15 of L (median over seeds), for L in
    {1, 15, 40, 65, 90, 120, 150};
  - scores above 100 are allowed for siêu khó configs.

### Tests (per game `engine.test.ts`)
- `fromLevel(L)` passes `configSchema` for L = 1..150 (every integer). Same L gives a deep-equal config.
- Preset anchors match.
- Monotone: estimateSolveSec is non-decreasing over L, and so is the median analyze score over ≥5 seeds on a
  grid (small noise ≤ 5 tolerated).
- Solvable: for L in {1, 25, 50, 75, 100, 125, 150} × 3 seeds, `solve()` replays to done, within the perf budget.
- Calibration: easy and expert preset estimates sit in their ranges, and `planTimeLimit(estimate(fromLevel(150)),
  150).capped === false`.
