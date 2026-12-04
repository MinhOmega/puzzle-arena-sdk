<!-- SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh -->
<!-- SPDX-License-Identifier: Apache-2.0 -->

# Puzzle Arena Game SDK

This guide is for designers (and their AI agents) who build a new minigame for Puzzle Arena outside the core team.
It covers the module format, the engine contract, the difficulty and performance rules, the Vietnamese copy and
the visual design language. It also explains how the validator (`game:check`) and the import pipeline work.

The SDK example game is in `sdk/template/` ("Về Chỗ", id `example--home-tiles`). It passes every validator rule.
Copy it rather than starting from scratch.

Contents:
1. How external games get into the platform
2. Module layout and id
3. The contract: engine, meta, View, index
4. Determinism rules
5. Difficulty: solvability, `solve`, `analyze`, the dial
6. Performance budgets
7. Vietnamese copy rules
8. Design language (View)
9. Originality rules
10. The validator (`game:check`)
11. Workflow: scaffold → develop → preview → check → package → import
12. Submission checklist

---

## 1. How external games get into the platform

Game engines run in three places:
- in the player's browser (instant feedback);
- on the server, where RoomDO/ShardDO replay every move of every player for anti-cheat (up to 5 000 players per
  room);
- in tests.

So the platform **never loads third-party code at runtime**: no `eval`, no remote `import()`, no dynamic Worker
code. Workers forbid `eval` anyway, and runtime loading would be a supply-chain hole.

External games enter at **build time only**:

```
designer                                     Puzzle Arena admin
────────                                     ──────────────────
scaffold from sdk/template
develop in src/games/<id>  (own checkout)
preview at /dev/<id>
npm run game:check -- src/games/<id>
npm run game:pack -- src/games/<id> --author …
        ── <id>-v<version>.zip ──────────▶   npm run game:import -- <id>-v<version>.zip
                                              (validator again, id collision check, copy into src/games/<id>)
                                              human review of the printed checklist
                                              commit → CI (tsc + all tests + build) → normal deploy
```

The validator is a quality gate. It is not a security boundary: an admin always reads the code before it ships.

## 2. Module layout and id

A module is one folder that will live at `src/games/<id>/`:

| file | required | content |
|---|---|---|
| `engine.ts` | yes | `export const engine: GameEngine<…>`: pure, deterministic rules (browser + server) |
| `meta.ts` | yes | `export const meta: GameMeta`: Vietnamese name, tagline, rules, admin config form |
| `View.tsx` | yes | the React board: SVG inside `_kit/BoardFrame`, Astryx components for chrome |
| `index.ts` | yes | `export default {engine, meta, View}` (typed `GameModule`) |
| `DIFFICULTY.md` | yes | about one page: knobs, solvability, calibration, sources |
| `engine.test.ts` | yes | game-specific vitest tests |
| `assets/` | no | small static files only: `.svg .png .webp .jpg .json .txt .md`, ≤ 256 KB each, ≤ 1 MB total |
| `game.json` | workshop only | gallery metadata: `id, name, description, author, github, license (OSI SPDX), screenshots, sdkVersion` |

Nothing else is allowed: no helper files, no nested code. Put helpers in `engine.ts` (engine side) or `View.tsx`
(UI side). This keeps a review to four code files. (The 20 built-in games predate the SDK and some of them use
helper files.)

Write the module **as if it already lived in `src/games/<id>/`**. Import the platform with relative paths:
`../../shared/game-contract`, `../../shared/rng`, `../../shared/difficulty`, `../_kit/BoardFrame`,
`../_kit/palette`. The validator rebuilds that layout around your folder wherever it is.

**Id**: `<namespace>--<game>`, both parts kebab-case, ≤ 40 characters. Examples: `acme--river-cross`,
`lan-nguyen--tile-tide`. The namespace is you (studio, handle). The id is the folder name, the URL
(`/dev/<id>`), the chunk name and the key stored with every round, so it never changes after import. Change the
`engine.version` number instead.

## 3. The contract

The source of truth is `src/shared/game-contract.ts`. Read it in full. This section summarises what the SDK requires.

### 3.1 Engine (`engine.ts`)

```ts
export const engine: GameEngine<Config, Puzzle, State, Move> = {
  id: 'acme--river-cross',
  version: 1,                 // bump when generation or rules change: old seeds must not replay with new rules
  configSchema,               // zod object with SAFE bounds; cross-field checks in .superRefine (Vietnamese messages)
  moveSchema,                 // zod schema of ONE move: the server validates every move with it before apply()
  presets: {easy, medium, hard, expert},
  generate(config, rng) {},   // deterministic, ALWAYS solvable (§5)
  init(puzzle, config) {},    // initial state (copy arrays: never share them with the puzzle)
  apply(state, move, ctx) {}, // new state, or null for an illegal move. Never mutate, never throw.
  status(state, ctx) {},      // {done, failed, progress 0..1, score, penaltyMs?}
  solve(puzzle, config) {},   // move list that replays to done (§5)
  analyze(puzzle, config) {}, // {par, exact, score, metrics} (§5)
  fromLevel(level) {},        // difficulty dial 1..150 → full config (§5)
  estimateSolveSec(config) {},// expected seconds of a typical player (§5)
};
```

The contract marks `solve`, `analyze`, `fromLevel` and `estimateSolveSec` as optional, but **the SDK requires all
four**. The admin dial, the time limits and the solvability proof depend on them.

Rules for `apply`:
- Return a **new** state object. Do not change `state`, `move`, `config` or `puzzle`. The validator deep-freezes
  them, so any write throws.
- Return `null` for every illegal move: out-of-range index, wrong phase, a move after the win, a move past a cap.
  It must never throw on a move that passes `moveSchema` (the validator fuzzes this).
- Keep it fast. The server replays every move for every player (budget in §6).

Rules for `status`:
- `progress` is in 0..1 and reaches 1 when done. It ranks players who did not finish.
- `score` is a game-specific tie-breaker.
- `failed` means unrecoverable (out of moves, topped out). The platform may let the player restart.
- `penaltyMs` (optional) is a time penalty derived from the state only, e.g. bought hints.

Optional server hooks:
- `validateTiming(state, ctx, elapsedMs)`: a hard anti-cheat verdict for time-driven games (ticks ahead of the
  clock). The server rolls back the batch, so only use checks an honest client recovers from.
- `flagPlay(state, ctx)`: a soft behavioural flag (e.g. superhuman reaction times). It is shown to admins and
  never rejects a move.

### 3.2 Time-driven ("realtime") games

Time is a **move**, never a clock read. A falling piece advances with `{t: 'tick'}` moves, and a timed reveal
carries the client's play time: `{t: 'hide', ms}` stamped from `GameViewProps.elapsedMs`. The move log alone
determines the final state, so the server replays it exactly. Set `meta.realtime = true` and implement
`validateTiming` so a client cannot run its clock ahead of the server.

### 3.3 Secret mode (hidden information)

If your puzzle hides something the player must not see yet (card faces, a sequence, hidden layers), implement
`engine.secret` (contract in `game-contract.ts`; this section is everything a game needs to know about it):
- `isSecret(config)`: whether this config hides information.
- `view(state, ctx)`: the public projection: exactly what the player may see now, as small JSON. Prefer the
  state's own shape with hidden cells set to `null`, so one View renders both modes.
- `perPlayer` (default true): every player gets a different, equally hard layout.
- `predict(view, move)` (optional): an optimistic view for instant feedback while the server answers.

In secret mode the server generates the puzzle per player, so `generate` must take **< 5 ms**. The View receives
`isSecret`, `puzzle` = the initial view, `state` = the latest server view, and `pendingMove`.

Rules for engines:
- `view()` contains only what the player can legitimately see right now (examples: face-up or matched cards,
  revealed cells, letters and already-solved words, the sequence steps currently shown). Write a test that scans
  every view over many seeds and fails if a secret value appears.
- The engine module is still bundled into the client (shared code), but in secret mode the client never calls
  `generate/init/apply` with real data. Keep large secret-only data (e.g. dictionaries) usable on the server; the
  client chunk must not need it for secret configs.
- Nothing secret may reach a client: not the seed, the puzzle or the state, and not spectators or eliminated
  players either. Answers leaked by another player must be useless: that is what `perPlayer` is for.
- Playgrounds: the platform's `/dev/<id>` simulates the server locally (generate → view → apply → view); the SDK
  playground (`npm run dev`) does not simulate secret mode. `game:check` runs the secret-mode checks
  (`behaviour.secret`) in both.

### 3.4 Meta (`meta.ts`)

```ts
export const meta: GameMeta = {
  id: 'acme--river-cross',
  name: 'Qua Sông',                                   // ≤ 24 characters
  tagline: 'Đưa cả nhóm qua sông mà không ai bị bỏ lại.',  // one sentence
  rules: ['…', '…', '…'],                              // 3–6 items
  configFields: [                                      // one per configSchema key, same kind and bounds
    {key: 'size', label: 'Kích thước bàn', kind: 'int', min: 4, max: 10},
    {key: 'mode', label: 'Kiểu chơi', kind: 'enum', options: [{value: 'a', label: '…'}]},
    {key: 'hints', label: 'Hiện gợi ý', kind: 'bool', help: '…'},
  ],
  realtime: false,
};
```

Field kinds map to schema types:

| kind | configSchema |
|---|---|
| `int` | `z.number().int().min(a).max(b)`; the field's `min`/`max` must stay inside the schema bounds |
| `bool` | `z.boolean()` |
| `enum` | `z.enum([...])`; every option value must be in the enum |
| `text` | `z.string().max(n)`; the field's `maxLength` ≤ n |
| `image` / `stock-image` | string R2 key / integer stock id |

The admin form is generated from `configFields`: a schema key without a field cannot be set by admins.

### 3.5 View (`View.tsx`)

```ts
function MyView({config, puzzle, state, onMove, readOnly, status, timeLeftMs, elapsedMs, isSecret, pendingMove}: GameViewProps<C, P, S, M>)
```

- Render from `puzzle` + `state` only. Send moves with `onMove(move)`: the harness validates them with
  `engine.apply`, records them and streams them to the server.
- `readOnly` = spectator or replay. Render the same board and ignore all input: no handlers, no focus.
- Local UI state (a selection, a drag) is not a move. Only send moves that change the game state.
- Full design rules in §8.

### 3.6 Index (`index.ts`)

```ts
import type {GameModule} from '../../shared/game-contract';
import {engine} from './engine';
import {meta} from './meta';
import {MyView} from './View';

const mod: GameModule = {engine, meta, View: MyView};
export default mod;
```

The platform auto-discovers `src/games/<id>/index.ts` (client, lazy chunk), `engine.ts` (server) and `meta.ts`
(admin). There is no registry to edit.

## 4. Determinism rules

The same seed must give the same puzzle in every browser and in the Worker, and the same move log must give the
same state. In `engine.ts` and `meta.ts`:
- **Randomness only from the `rng` argument** of `generate` (`next`, `int`, `bool`, `pick`, `shuffle`, `fork`).
  No `Math.random`, no `crypto`.
- **No clocks**: no `Date`, `performance`, timers (`setTimeout`, `requestAnimationFrame`…). Time is a move (§3.2).
- **No environment**: no `window`, `document`, `globalThis`, `navigator`, storage, `fetch`, `process`, `require`,
  dynamic `import()`, `import.meta`, `eval`, `Function`.
- **No locale-dependent output** (`Intl`, `localeCompare`, `toLocale*`): browsers and the Worker differ.
- **No GC-dependent behaviour** (`WeakRef`, `FinalizationRegistry`) and no prototype patches.
- **Imports**: only `zod`, `../../shared/game-contract`, `../../shared/rng`, `../../shared/difficulty`,
  `../_kit/search` (fast search structures), `../_kit/words` (word lists) and `./assets/*.json`.
- **JSON only**: config, puzzle, state, moves (and secret views) are plain JSON: finite numbers, strings,
  booleans, null, arrays, plain objects. No `Map`, `Set`, typed arrays, class instances, `undefined` in arrays,
  `NaN` or `Infinity`. They travel over WebSocket and are stored.
- Module-level memo caches are fine if they are pure (same input → same output), like `homeTable` in the template.
- Iterate in a defined order (arrays, sorted keys). Do not rely on float results that differ between engines: stay
  with integers where you can.

## 5. Difficulty: solvability, `solve`, `analyze`, the dial

Read `docs/DIFFICULTY.md` (rules for every game).

**Solvable by guarantee** (§3 there). In order of preference:
1. construct backwards from a solved state (reverse moves, reverse removal, the template's cycle construction);
2. generate, then verify with a solver under a deterministic **node budget** (not a clock) and reroll from the same
   `rng` stream;
3. if the budget runs out, fall back to a construction that is solvable by design.

Never emit an unverified puzzle.

**`solve(puzzle, config)`** returns a move list. Replayed with `apply` from `init`, every move passes `moveSchema`,
none returns `null`, and the last state is `done`. It is the executable proof that the puzzle is solvable, and the
"Tự giải" button replays it. It must be deterministic, need not be optimal, and must stay well under 2 s at the
schema bounds. For strategy games (reach N lines, a target tile, a height), it is the bot that plays the seeded
sequence, and the generator makes sure that bot reaches the target for that seed.

**`analyze(puzzle, config)`** returns `{par, exact, score, metrics}`:
- `par`: optimal or estimated move count, `exact: true` only when proven;
- `score`: difficulty on the dial scale (≈ 1..100, up to 150 for "Siêu khó"). `analyze(generate(fromLevel(L)))`
  must land within ±15 of L;
- `metrics`: a few Vietnamese-labelled numbers for the admin preview.

**The dial** (§9 there). The admin drags one level 1..150 per round:
- `fromLevel(level)` is pure, deterministic (no rng), monotone (harder knobs never ease) and passes
  `configSchema` for every integer 1..150. At `PRESET_LEVEL` (easy 15, medium 40, hard 65, expert 90) it returns
  the preset. 101..150 is "Siêu khó": towards the schema bounds, still solvable and within the perf budget. Mix
  several knobs rather than pushing one to the extreme.
- `estimateSolveSec(config)` is the expected time of a typical player, cheap (no generate), non-decreasing along
  `fromLevel`. Calibration: easy preset 30–60 s, expert 180–300 s. The level-150 estimate with the +100 % buffer
  must stay ≤ 3 600 s.
- A simple, robust way to get `score` right: compute the expected seconds of the actual puzzle and invert the dial
  curve (`levelForSeconds` in the template).

## 6. Performance budgets

Phone-class CPU, any config inside the schema bounds:

| what | budget |
|---|---|
| `generate` + `analyze` | p95 < 50 ms, worst < 200 ms |
| `generate` in secret mode (one puzzle per player on the server) | < 5 ms |
| `solve` | < 2 s |
| `apply` | mean < 100 µs over a long move log (the server replays every move for 5 000 players) |
| client chunk (engine + meta + View, minified + gzip, shared deps excluded) | ≤ 25 KB |
| engine (minified + gzip; ships in the Worker for every room) | ≤ 40 KB |

The validator measures wall-clock budgets at 3× by default, because CI runners and dev machines are often loaded.
Use `--strict` (or `PERF=1`) on an idle machine to assert the real budgets. Correctness must never depend on the
clock: generators and solvers use deterministic op/node budgets.

Board size is a performance question too: the minimum touch target is about 28 px, so a 360 px wide phone fits at
most ~12 columns. Cap the schema bounds accordingly, or document pan/zoom.

## 7. Vietnamese copy rules

Players and admins see Vietnamese only. Code, comments and identifiers stay in English.

- **`name`**: 1–3 words, Title Case Vietnamese, ≤ 24 characters, no English brand words.
  Example: `Về Chỗ`, `Tắt Đèn`, `Phân Loại Màu`.
- **`tagline`**: one sentence saying the goal, ending with a period, ≤ 90 characters.
  Example: `Đổi chỗ hai ô bất kỳ để đưa mọi số về đúng vị trí.`
- **`rules`**: 3–6 short items, ≤ 220 characters each, read before the round starts.
  - Order: how to act (`Chạm…`, `Kéo…`, `Vuốt…`), then the constraints, then special cases, and last the win
    condition starting with `Thắng khi…`.
  - Name controls by touch first (`Chạm`), not `Click`.
  - Say what is always visible ("luôn hiện phía trên bàn") when a config changes the rules.
- **`configFields`**: `label` is a short noun phrase with the unit in parentheses (`Chiều rộng (ô)`,
  `Giới hạn lượt (0 = không giới hạn)`). `help` is one sentence explaining the effect on difficulty. Enum option
  labels are 1–3 words.
- **Schema error messages** (`superRefine`) are full Vietnamese sentences that say how to fix the value:
  `Số lần đổi tối đa là 15 (số ô − 1).`
- **`analyze().metrics`** keys are Vietnamese labels (`'Nước tối thiểu'`, `'Bàn'`).
- **In the View**: HUD text and `aria-label`s are Vietnamese too (`Lượt`, `Tối thiểu`, `Ô hàng 2 cột 3: số 7`).
- Use proper diacritics, `×` for dimensions (`5×5`), the Vietnamese ellipsis style `1, 2, 3…`, and no exclamation
  marks in rules.

## 8. Design language (View)

The platform uses the **Astryx** design system (`npx astryx component <Name>` prints props; `npx astryx docs
tokens` lists the tokens). The validator enforces the rules marked ✔.

**Chrome vs board**
- ✔ Chrome (labels, HUD lines, buttons, legends) uses **Astryx components only**, imported from deep paths:
  `@astryxdesign/core/Text`, `…/VStack`, `…/HStack`, `…/Button`, `…/Badge`. No `<div>`, `<span>`, `<button>`.
  Prefer few, light components (`Text`, `VStack`, `HStack`): every component adds to your chunk.
- ✔ The board is **SVG** (or `<canvas>` for per-frame games) inside **`<BoardFrame aspect={w / h}>`** from
  `../_kit/BoardFrame`. BoardFrame sizes the board for every screen and marks it for the pointer heatmap and the
  spectator cursor. Use SVG user units (a `viewBox`) inside: they scale, pixels do not.
- ✔ No global CSS: no `.css` imports, no injected stylesheets. Board CSS goes in a `<style>` element inside the
  SVG, with class names prefixed by a short game prefix (`ht-` in the template).

**Colour**
- ✔ No raw colours: no `#hex`, `rgb()`, `hsl()` or named colours (`white`, `red`). Use tokens:
  - pieces: `colorAt(i)` / `PIECE_COLORS` from `../_kit/palette` (12 theme-aware categorical colours);
  - ramps: `var(--color-data-<ramp>-1..5)` (blue, shamrock, orange, pink, purple, red, teal, yellow, gray);
  - surfaces and text: `var(--color-background-card|muted|surface|inverted)`, `var(--color-text-primary|secondary)`,
    `var(--color-on-light|on-dark)`;
  - state: `var(--color-accent)`, `var(--color-success)`, `var(--color-error)`, `var(--color-border-emphasized)`,
    focus `var(--focus-outline-color)`.
- ✔ Every `var(--…)` must exist in Astryx (`--pa-*` are platform variables). A misspelled token silently renders
  nothing.
- **Colour is never the only signal**: pair every piece colour with a symbol (`PIECE_SYMBOLS[i]` from the
  palette), a shape or a number, for colour-blind players. Both light and dark themes must work, which tokens give
  you for free.

**Sizes**
- ✔ No `px` literals. Spacing and radius come from `var(--spacing-*)` / `var(--radius-*)` or the components' props
  (`gap={3}`). Two exceptions: media-query breakpoints, and CSS transform functions on SVG elements, where px are
  user units.

**Motion**
- ✔ Animate `transform` and `opacity` only (no width, fill, top…).
- ✔ Durations and easing come from tokens: `var(--duration-fast|medium|slow)`, `var(--ease-standard|entrance|exit|move)`.
  No raw `200ms`, no `cubic-bezier()`.
- ✔ Respect reduced motion: `@media (prefers-reduced-motion:reduce){…animation:none; transition:none}` (or
  `matchMedia`). Keep animations short and never block input.

**Input**
- ✔ Pointer-agnostic: `onClick` or `onPointer*`. No `onMouse*` / `onTouch*` (they leave out touch or mouse).
  BoardFrame already sets `touch-action: none` on the board.
- Touch targets ≥ 28 px at 360 px width (cap your board size accordingly).
- ✔ Keyboard where natural (arrows for movement games, a roving `tabIndex` with Enter/Space to pick for grid games;
  the template shows the pattern). Visible focus with `var(--focus-outline-color)`.
- ✔ `readOnly`: no handlers, no focusable elements, the same rendering. Spectators and replays use it.

**Layout**
- Phone portrait 360×640 up to desktop. Test the smallest and the largest configs in the playground (`?phone=1`).
- Put rule hints that depend on the config (pattern, order, cycle) above the board with `Text type="supporting"`.

**No side effects**
- ✔ No network (`fetch`, WebSocket, beacons, external URLs, dynamic `import()`); assets ship in `assets/`.
- ✔ No `localStorage`/`sessionStorage`/`indexedDB`/cookies: all game state comes from props.

## 9. Originality rules

- **Allowed**: genre mechanics. Sliding blocks, match-3, sorting, flood fill, line drawing, word search and
  memory pairs are genres and anyone may build one. Classic public-domain puzzles (Lights Out maths, 15-puzzle,
  Sokoban-like pushing) are fine with your own levels and art.
- **Not allowed**: a recreation of a specific existing game. That covers its name (or a lookalike), characters,
  art, icons, music, sounds, level sets and its distinctive look, even when renamed or "inspired by". No trademarks
  in `name`, `tagline`, ids or assets.
- Your own art only, or assets with a licence that allows commercial redistribution. List them in
  `assets/LICENSE.md` with the source and licence.
- Word lists and dictionaries: licence compatible with closed-source distribution (no GPL), source cited in
  `DIFFICULTY.md`.
- The admin rejects submissions that break these rules, whatever the validator says.

## 10. The validator (`game:check`)

```
npm run game:check -- <module-dir> [--quick] [--strict] [--json] [--seeds N]
                                   [--no-typecheck] [--no-bundle] [--no-runtime] [--no-tests] [--timeout-sec N]
```

(Until the npm script exists: `node scripts/game-check.ts <module-dir> …`. Node ≥ 22.18 runs TypeScript directly.)

It prints a readable report, or JSON with `--json`, and exits non-zero if any rule fails. `WARN` does not fail.

How it works:
1. It copies your folder into a temporary mirror of the repo (`<tmp>/src/games/<id>`, shared code copied, `_kit`
   and `node_modules` linked) and adds your id to `GameId` there. Your checkout is never modified.
2. Static rules run on the AST (engine purity and imports, View design rules).
3. `tsc` runs on the mirror and reports errors in your files only.
4. vite builds your client chunk and your engine to measure their sizes, and an SSR bundle for the runtime checks.
5. Runtime checks run in a child process with Node's permission model: read-only access to the mirror, no writes,
   no child processes, no `eval`, empty environment and a timeout. An infinite loop fails the `runtime` rule
   instead of hanging.
6. Your `engine.test.ts` runs with vitest (`--no-tests` skips it; `game:import` always skips it because it runs
   untrusted code without the sandbox; CI runs it after the review).

Rules (ids are stable, `--json` reports them):

| id | checks |
|---|---|
| `structure.files` | the six required files, nothing else except `assets/` |
| `structure.id` | `<namespace>--<game>` kebab-case, = folder name inside `src/games` |
| `structure.index` | `export default {engine, meta, View}` from `./engine`, `./meta`, `./View` |
| `structure.assets` | allowed types and sizes; SVGs without scripts or external links |
| `structure.game-json` | when `game.json` exists (required by the workshop): id, name, description, author, GitHub handle, OSI-approved SPDX licence (copyleft = warning), 1–6 screenshots under `assets/`, `sdkVersion` |
| `typecheck` | no TypeScript errors in the module |
| `engine.purity` | §4 forbidden globals and APIs (locale-dependent calls are a warning) |
| `engine.imports` | §4 import allowlist |
| `view.imports` | `react`, `@astryxdesign/core/<Component>`, `../../shared/*`, `../_kit/*`, the module |
| `view.board-frame` | `BoardFrame` imported and rendered |
| `view.elements` | no raw HTML elements (SVG/canvas only) |
| `view.tokens` | no hex/rgb/hsl/named colours, no px literals |
| `view.token-names` | every `var(--…)` exists |
| `view.no-global-css` / `view.no-network` / `view.no-storage` | §8 side effects |
| `view.motion` | transform/opacity, token durations/easing, reduced-motion fallback |
| `view.pointer` | no `onMouse*`/`onTouch*`, at least one click/pointer handler |
| `view.read-only` | `readOnly` is used |
| `view.keyboard` | keyboard handlers or `tabIndex` (warning only) |
| `contract.exports` | every engine member of §3.1, including `solve`, `fromLevel`, `estimateSolveSec`, `analyze` |
| `contract.presets` | the four presets pass `configSchema` |
| `meta.id` | `meta.id` = `engine.id` = module id |
| `meta.copy` | Vietnamese name/tagline/rules/labels present; length and English-word warnings |
| `meta.rules` | 3–6 non-empty rules |
| `meta.config-fields` | field keys, kinds, bounds and enum options match `configSchema` |
| `behaviour.determinism` | same seed → same puzzle and init; same moves → same final state |
| `behaviour.json` | config, puzzles, states and moves are plain JSON |
| `behaviour.solve` | `solve()` moves pass `moveSchema` and replay to done, 4 presets × N seeds |
| `behaviour.no-mutation` | `init/apply/status/solve/analyze` on deep-frozen inputs |
| `behaviour.illegal-moves` | fuzzed schema-valid moves: `apply` returns `null` or a valid state, never throws |
| `behaviour.random-configs` | random in-bounds configs generate puzzles that `solve()` finishes |
| `behaviour.secret` | secret views are JSON and ≤ 64 KB (secrecy itself needs your own test) |
| `dial.schema` | `fromLevel(1..150)` passes the schema, deterministic |
| `dial.anchors` | `fromLevel(PRESET_LEVEL[d])` equals (or is within 15 % of) `presets[d]` |
| `dial.monotone` | `estimateSolveSec` and the median `analyze().score` never decrease (score noise ≤ 5); knobs that go up and down are a warning |
| `dial.calibration` | easy 30–60 s, expert 180–300 s, level 150 not capped |
| `dial.score` | median score within ±15 at levels 1, 15, 40, 65, 90, 120, 150 |
| `dial.solvable` | `solve()` replays to done at levels 1, 25…150 |
| `perf.generate` / `perf.secret` / `perf.solve` / `perf.apply` | §6 budgets (3× unless `--strict`) |
| `bundle.view` / `bundle.engine` | §6 size budgets |
| `tests.module` | your `engine.test.ts` passes |
| `runtime` | the sandboxed runtime checks completed (no crash, no timeout) |

The template's output is the reference: every rule passes except `behaviour.secret` and `perf.secret` (skipped,
not a secret game).

## 11. Workflow

1. **Get the platform**: a checkout of the Puzzle Arena repository (or the SDK snapshot the team gives you), then
   `npm ci`.
2. **Scaffold**: `npm run game:new -- <namespace>--<game> --name "<Tên tiếng Việt>"`. This copies
   `sdk/template` into `src/games/<id>/` and replaces the id and the name. Then run `npm run game:ids` so that
   `GameId` includes your id (once the generated id list is in place; until then add the id to `GAME_IDS` in
   your own checkout only).
3. **Design**: rules first (`DIFFICULTY.md`: knobs, solvability strategy), then `engine.ts` + `engine.test.ts`,
   then `meta.ts`, then `View.tsx`.
4. **Preview**: `npx vite --port 5199`, open `http://localhost:5199/dev/<id>`. Useful query parameters:
   `?difficulty=easy|medium|hard|expert`, `seed=…`, `ro=1` (spectator mirror side by side), `phone=1` (360 px
   frame), `secret=1` (force secret mode), `cfg=<base64url JSON>` (custom config). Use "Tự giải" to watch
   `solve()`. Try the smallest and the largest configs on a phone.
5. **Check**: `npm run game:check -- src/games/<id>` until it reports `RESULT: PASS`. Use `--quick` while
   iterating, and a full run before packaging.
6. **Package**: `npm run game:pack -- src/games/<id> --author "Tên <email>"`. This runs a quick check, then writes
   `<id>-v<version>.zip` with your module under `<id>/` and a `manifest.json` (`id`, `version` = `engine.version`,
   `author`, `hash` = sha256 of the files, validator summary).
7. **Submit** the zip to the Puzzle Arena team.

**Sharing through the workshop** (recommended): open a PR that adds `games/<id>/` (+ `game.json`) to the Puzzle
Arena Workshop repository, one game per PR. CI runs this validator. After review and merge, an approver records
the version in `registry/approved.json`, pinned to the commit SHA and the tree hash. Deployments then run
`npm run game:install -- <id>@<version> --registry github:<owner>/<workshop-repo>`, which verifies every byte
against the pin and records it in `games.lock.json`. `npm run game:update -- <id>` shows the code diff of the
next approved version before installing it. `npm run game:verify` (also a test in CI) re-hashes installed games
against the lock file, so a hand edit or tampering fails the build. `--online` also fails on revoked versions.

**Licences.** Every workshop game declares exactly one OSI-approved SPDX licence in `game.json` (`license`); the
workshop CI rejects a missing or non-OSI one. The SDK, the template included, is Apache-2.0: files you start from
the template keep its SPDX header (the licence asks you to keep the notices). Add your own copyright line. Apache-2.0
is the simplest choice for the whole game. Another OSI licence covers only your own changes.

**Private / local** (zip): Admin side: `npm run game:import -- <zip|dir>` re-runs the full validator (sandboxed, without module tests),
refuses on failure, on an id collision or on a manifest hash mismatch, copies the module into `src/games/<id>/`,
regenerates the id list and prints the review checklist. The game ships with the next normal deploy after
review and a green `npm run ci`.

## 12. Submission checklist

- [ ] `game:check` passes (full run, not `--quick`).
- [ ] Original game: no names, art, sounds or levels of an existing branded game (§9); asset licences listed.
- [ ] `DIFFICULTY.md`: knobs, solvability strategy, measured calibration (how you timed real players), sources.
- [ ] Played on a phone (360×640) and a desktop, easy and level 150, light and dark theme, with a keyboard, and in
      spectator mode (`ro=1`).
- [ ] Reduced motion checked (OS setting on).
- [ ] Secret mode (if any): a test proves no secret value ever appears in `view()`.
