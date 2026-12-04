---
name: puzzle-arena-game
description: Design and build a new minigame module for Puzzle Arena (the elimination puzzle tournament on Cloudflare) end to end, from the SDK template to a validated, packaged zip. Use when asked to create, port or finish a Puzzle Arena game, to make a game pass `game:check`, or to package a game for import. Covers the engine contract (deterministic engine, solve, analyze, the 1..150 difficulty dial, secret mode, realtime ticks), Vietnamese copy and the Astryx board design language.
---
<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Build a Puzzle Arena game

You are building a module that will live at `src/games/<id>/` and run in three places: the player's browser, the
server (which replays every move of up to 5 000 players for anti-cheat) and tests. It enters the platform at
BUILD time only, after the validator and an admin review. Nothing is loaded at runtime.

**Read first**: `docs/GAME-SDK.md` (the full SDK: contract, rules, design language, validator rules) and
`src/shared/game-contract.ts`. The working example is `sdk/template/` ("Về Chỗ", id `example--home-tiles`). It
passes every rule. Copy its patterns.

If the `puzzle-arena-sdk` MCP server is connected, its tools do the same steps: `get_contract`,
`get_design_tokens`, `scaffold_game`, `validate_game`, `preview_game`, `package_game`.

## 0. Ground rules

- Original games only. Genre mechanics are fine (sorting, sliding, flood fill, line drawing, pairs). A
  recreation of a specific branded game is not: its name, characters, art, sounds, levels or look, even renamed.
  Pick your own name and visual identity. (docs/GAME-SDK.md §9.)
- Exactly six files plus optional `assets/`: `engine.ts`, `meta.ts`, `View.tsx`, `index.ts`, `DIFFICULTY.md`,
  `engine.test.ts`. No helper files: helpers go inside `engine.ts` or `View.tsx`.
- Player- and admin-facing text is Vietnamese. Code, comments and identifiers are English.
- Do not edit platform files (`src/shared`, `src/client`, `src/worker`, other games, registries, `package.json`).

Commands below use npm scripts. If a script is missing in your checkout, run the file directly:
`node scripts/game-new.ts …`, `node scripts/game-check.ts …`, `node scripts/game-pack.ts …`.

## 1. Choose the id and scaffold

- Id: `<namespace>--<game>`, kebab-case, ≤ 40 characters (`acme--river-cross`). It never changes later.
- `npm run game:new -- <id> --name "<Tên tiếng Việt>"` copies `sdk/template` into `src/games/<id>/`.
- `npm run game:ids` so `GameId` includes the id. If that script does not exist yet, add the id to `GAME_IDS` in
  your own checkout only, and never submit that change.

## 2. Design the rules on paper (DIFFICULTY.md)

Before writing code, write `DIFFICULTY.md` (about one page):
- the goal, a move, and what is illegal;
- the knobs that really change difficulty (size, count, hidden info, move cap, speed) and their safe bounds;
  a 360 px phone fits ~12 columns at the 28 px minimum touch target;
- the solvability strategy, in order of preference:
  1. construct backwards from the solved state;
  2. generate, then verify with a solver under a deterministic node budget and reroll from the same rng;
  3. fall back to a construction that is solvable by design;
- how `par` is known (exact or estimated) and how you will calibrate the solve time;
- sources for the maths or the genre research.

## 3. Engine (`engine.ts`)

Implement the whole contract (`docs/GAME-SDK.md` §3.1): `id`, `version`, `configSchema`, `moveSchema`,
`presets`, `generate`, `init`, `apply`, `status`, `solve`, `analyze`, `fromLevel`, `estimateSolveSec`.

Determinism (the validator fails on any of these):
- randomness only from the `rng` argument; no `Math.random`, `Date`, `performance`, timers, DOM, `globalThis`,
  `fetch`, `process`, `eval`, `Intl`/`toLocale*`;
- imports only `zod`, `../../shared/{game-contract,rng,difficulty}`, `../_kit/search`, `../_kit/words`,
  `./assets/*.json`;
- config, puzzle, state and moves are plain JSON (no Map/Set/typed arrays/class instances/NaN).

Correctness:
- `apply` returns a NEW state, never mutates its inputs, returns `null` for every illegal move (including after
  the win), and never throws on a schema-valid move. Keep it O(board): the server replays every move.
- `init` copies arrays from the puzzle.
- `status.progress` is in 0..1 and equals 1 when done.
- Time-driven mechanics are moves (`{t: 'tick'}`, `{t: 'hide', ms}` stamped with `elapsedMs`), never clock reads.
  Set `meta.realtime` and implement `validateTiming`.
- Hidden information means secret mode: `engine.secret` with `isSecret`, `view` (hidden cells → `null`),
  `perPlayer`, optional `predict`. `generate` must take < 5 ms. Add a test that no secret ever appears in a view.

Difficulty (`docs/DIFFICULTY.md` §3–§9):
- `solve(puzzle, config)` returns moves that pass `moveSchema` and replay to `done`. It is deterministic and
  bounded (< 2 s).
- `fromLevel(L)`, for L = 1..150: pure, monotone, always passes the schema, and equals the presets at 15/40/65/90.
  101..150 ramps towards the schema bounds while staying solvable and fast.
- `estimateSolveSec(config)`: easy preset 30–60 s, expert 180–300 s, non-decreasing along the dial, level 150 ≤
  1 800 s.
- `analyze().score` within ±15 of L for generated puzzles. The easy way: compute the expected seconds of the
  actual puzzle and invert the dial curve (`levelForSeconds` in the template).

## 4. Tests (`engine.test.ts`)

`game:check` already runs the generic checks (determinism, solve replay, mutation, fuzzing, dial, perf). Test
what only your game knows: exact par on small cases, the generator invariants, rule edge cases, illegal moves,
and secrecy of views. Annotate fixtures with their types (CI typechecks tests).

## 5. Meta (`meta.ts`), Vietnamese copy

- `name` ≤ 24 characters; `tagline` is one sentence with the goal; `rules` has 3–6 items, ending with `Thắng khi…`.
- One `configFields` entry per `configSchema` key, with the same kind and bounds: `int` ↔ `.int().min().max()`,
  `bool` ↔ `boolean`, `enum` ↔ `z.enum` (same values). `label` is a noun phrase with its unit, `help` is one
  sentence about the effect on difficulty.
- `superRefine` messages say in Vietnamese how to fix the value.
- Details and examples: `docs/GAME-SDK.md` §7.

## 6. View (`View.tsx`), design language

- Chrome comes from Astryx deep imports only (`@astryxdesign/core/Text`, `VStack`, `HStack`…). No `<div>`,
  `<span>`, `<button>`. Check props with `npx astryx component <Name>`.
- The board is SVG with a `viewBox` (user units), inside `<BoardFrame aspect={w / h}>` from `../_kit/BoardFrame`.
- Colours are tokens only: `colorAt(i)` / `PIECE_COLORS` from `../_kit/palette`, always paired with
  `PIECE_SYMBOLS[i]` or a number/shape; `var(--color-…)` for surfaces, text and state. No hex, `rgb()` or named
  colours, and no `px` literals. Every `var(--…)` must exist (`get_design_tokens` lists them).
- Motion: `transform`/`opacity` only, `var(--duration-*)` and `var(--ease-*)`, plus a
  `@media (prefers-reduced-motion:reduce)` block. Board CSS lives in a `<style>` inside the SVG with prefixed
  class names.
- Input: `onClick`/`onPointer*` (never `onMouse*`/`onTouch*`); keyboard with a roving `tabIndex` + arrows +
  Enter/Space (the template's `onKey`); visible focus with `var(--focus-outline-color)`.
- `readOnly`: the same rendering, no handlers, no focus. Selection and drag state stay local; only real moves go
  through `onMove`.
- No network, no storage, no global CSS. HUD text and `aria-label`s are Vietnamese.

## 7. Preview in the playground

`npx vite --port <free port>` (other agents may run dev servers: pick your own port), then open
`http://localhost:<port>/dev/<id>`:
- `?difficulty=easy|medium|hard|expert`, `&seed=…`;
- `&ro=1`: spectator mirror side by side;
- `&phone=1`: 360 px frame;
- `&secret=1`: force secret mode;
- `&cfg=<base64url JSON>`: a custom config.

Use "Tự giải" to watch `solve()`. Check the smallest and the level-150 config, the light and dark themes, the
keyboard, and reduced motion.

## 8. Validate

`npm run game:check -- src/games/<id>` (add `--quick` while iterating). Fix until `RESULT: PASS`. Common
failures and fixes:

| rule | usual cause → fix |
|---|---|
| `engine.purity` | `Math.random`/`Date` → use `rng`; time → a tick move |
| `behaviour.no-mutation` | `state.x.push(…)` / `tiles[i] = …` on the input → copy first (`slice()`, spread) |
| `behaviour.illegal-moves` | index out of range throws → bounds-check and `return null` |
| `behaviour.solve` | the solver emits a move that `moveSchema` rejects, or one move too few → replay it in your test |
| `meta.config-fields` | field bounds wider than the schema, or a schema key without a field |
| `dial.anchors` | `fromLevel(15/40/65/90)` ≠ presets → interpolate between the presets themselves |
| `dial.score` | the score is not on the dial scale → invert the dial curve (template `levelForSeconds`) |
| `view.tokens` | `'#fff'`, `'12px'`, `fill="white"` → tokens, SVG user units |
| `view.elements` | `<div>`/`<span>` → Astryx `VStack`/`Text` |
| `perf.generate` | search without a node budget → bounded search + constructive fallback |

For a CI log or an MCP client, `--json` gives the structured report. The validator runs your engine in a
sandboxed child process: a hang shows up as a failed `runtime` rule.

## 9. Share it (workshop) or package it (private)

**Workshop (public, preferred).** Add `game.json` next to the six files (`id`, Vietnamese `name`, `description`
≤ 280, `author`, `github` handle, OSI SPDX `license`, `screenshots`: 1–6 real captures under `assets/`,
`sdkVersion: 1`). `game:check` validates it (`structure.game-json`). Then open a PR that adds only
`games/<id>/` to the workshop repository (one game per PR, see its CONTRIBUTING.md). After review and merge, an
approver pins the version (commit SHA + tree hash) in `registry/approved.json`. Deployments install it with
`npm run game:install -- <id>@<version> --registry github:<owner>/<repo>`. An update = bump `engine.version` + a
new PR; every version is reviewed again.

**Private (zip).** `npm run game:pack -- src/games/<id> --author "Tên <email>"` runs a quick check and writes
`<id>-v<engine.version>.zip` with `manifest.json` (`id`, `version`, `author`, `hash`, validator summary). Hand the
zip to the Puzzle Arena team. They run `npm run game:import -- <zip>`, review the code and ship it with a normal
deploy. To change a game after import, bump `engine.version` and submit a reviewed code change (re-importing the
same id is refused).

## Done checklist

- [ ] `game:check` full run passes (not just `--quick`)
- [ ] DIFFICULTY.md: knobs, solvability, calibration with real timings, sources
- [ ] played on a phone and a desktop, easy and level 150, spectator mode, keyboard, reduced motion
- [ ] original name and art; asset licences in `assets/LICENSE.md`
- [ ] workshop: `game.json` complete and the PR touches only `games/<id>/`, or: zip packaged with your author line
