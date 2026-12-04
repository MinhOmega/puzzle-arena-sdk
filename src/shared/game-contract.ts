// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import type {ComponentType} from 'react';
import type {z} from 'zod';
import type {Rng} from './rng';
import {GAME_IDS} from './game-ids.generated';

/**
 * ============================ GAME CONTRACT ============================
 * Every minigame = a pure, deterministic ENGINE (runs in browser AND in the Worker/Durable Object
 * for anti-cheat replay) + a React VIEW (browser only) + META (admin config form, labels).
 *
 * Rules for engines (src/games/<id>/engine.ts):
 *  - NO React / DOM / window / Date.now() / Math.random() imports or calls. Pure TS only.
 *  - generate(config, rng) must be deterministic for a given seed, and MUST produce a solvable puzzle.
 *  - apply() must NOT mutate its input state; return a new state, or null for an illegal move.
 *  - Time-driven games (Tetris gravity, Sequence Memory playback) express time as explicit moves
 *    (e.g. {t:'tick'}) so a move log fully determines the final state.
 *  - States/moves/puzzles must be JSON-serializable (sent over WebSocket to spectators/server).
 */

/** Every game id, GENERATED from src/games/<id>/index.ts by scripts/gen-game-ids.ts (`npm run game:ids`, run by
 *  game:import). Built-in games keep their historical order; scripts/game-sdk-tools.test.ts checks the sync. */
export {GAME_IDS};
export type GameId = (typeof GAME_IDS)[number];

export const DIFFICULTIES = ['easy', 'medium', 'hard', 'expert'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export interface GameStatus {
  /** player reached the goal (solved / reached target) */
  done: boolean;
  /** unrecoverable state (topped out, no moves left, wrong answer in sequence...). Platform may allow restart. */
  failed: boolean;
  /** 0..1 progress, used to rank players who did not finish before the deadline */
  progress: number;
  /** game-specific raw score (lines, points, matched pairs...), tie-breaker after progress */
  score: number;
  /**
   * Optional time penalty in ms (e.g. bought hints). The server adds it to the measured finish time for ranking,
   * so penalties are server-authoritative. Must be derived from the state only (deterministic).
   */
  penaltyMs?: number;
}

export interface MoveContext<C, P> {
  config: C;
  puzzle: P;
}

export interface GameEngine<C = unknown, P = unknown, S = unknown, M = unknown> {
  id: GameId;
  /** bump when generation/rules change so old seeds are not replayed with new rules */
  version: number;
  /** zod schema of the full config (with sane bounds). Used to validate admin input server-side. */
  configSchema: z.ZodType<C>;
  /** zod schema of a single move. Server validates every incoming move with it before apply(). */
  moveSchema: z.ZodType<M>;
  /** ready-made configs per difficulty; admin may start from a preset then tweak fields */
  presets: Record<Difficulty, C>;
  generate(config: C, rng: Rng): P;
  init(puzzle: P, config: C): S;
  apply(state: S, move: M, ctx: MoveContext<C, P>): S | null;
  status(state: S, ctx: MoveContext<C, P>): GameStatus;
  /**
   * Hidden-information games (memory faces, scramble answers, hidden sort layers, future sequence...).
   * When present and `secret.isSecret(config)` is true the game runs in SERVER-ASSISTED SECRET MODE:
   *  - the server never sends the round seed, the puzzle, or the full state to players or spectators;
   *  - the puzzle is generated on the server only, per player (seed = hash(roundSeed, playerId)) unless
   *    `perPlayer === false`, so answers leaked by another player or a spectator are useless;
   *  - clients render only `secret.view(...)`: a public projection with NO answers. The server sends it at round
   *    start, after every accepted move, on resume and to spectators;
   *  - moves are sent immediately (no batching); the server applies them to the full state and replies with the
   *    new view + status. Finish time is measured on the server exactly as for other games.
   * See docs/GAME-SDK.md §3.3 (secret mode).
   */
  secret?: SecretMode<C, P, S, M, any>;
  /**
   * Optional difficulty analysis of a generated puzzle, shown in the admin config preview and the playground
   * (e.g. {par: 34, metrics: {'Nước tối thiểu': 34, 'Ngõ cụt': 5}}). `par` = optimal/expected move count when known.
   * Must be fast (< 200 ms) for any config inside configSchema bounds; use budgets and report `exact: false` when
   * the value is an estimate.
   */
  analyze?(puzzle: P, config: C): DifficultyReport;
  /**
   * Optional anti-cheat for time-driven games (e.g. Tetris gravity ticks). Called by the server after each
   * accepted batch with the server-measured elapsed play time (ms since round start, minus pauses).
   * Return null if plausible, or a short reason string (e.g. 'ticks-behind').
   * HARD verdict: the server rolls back the WHOLE batch and rejects it ('bad-timing'). Only use checks that an honest
   * client recovers from on its next batch (e.g. a clock ahead of the server). Never return a verdict that stays
   * true for the rest of the attempt (cumulative statistics, "was too fast at some point"): the player would be
   * stuck forever. Put behavioural suspicion in `flagPlay` instead.
   */
  validateTiming?(state: S, ctx: MoveContext<C, P>, elapsedMs: number): string | null;
  /**
   * Optional SOFT behavioural check (e.g. superhuman reaction-time consistency), evaluated by the server after each
   * accepted batch. Unlike `validateTiming` (a HARD verdict: the batch is rolled back and rejected), a non-null
   * result here never rejects or rolls back anything: the server records it once as a player flag (shown to admins
   * with the reason, like too-fast) so a human can review/kick. Statistics may be cumulative over the state, since
   * a false positive costs nothing but an admin look. Return a short reason, e.g. 'superhuman-reaction'.
   */
  flagPlay?(state: S, ctx: MoveContext<C, P>): string | null;
  /**
   * AUTO-SOLVER: the proof that a generated puzzle has a solution. Returns a move list that, replayed with `apply`
   * from `init(puzzle, config)`, reaches `status(...).done === true` (every move legal: apply never returns null).
   * Time-driven games include their tick / timestamp moves so the replay is exact. Return null only if no
   * solution was found within the budget: tests treat that as a generator bug.
   *  - Uses the FULL puzzle (secret-mode answers included): dev/admin/test only, never sent to players.
   *  - Deterministic, no Math.random / Date; may reuse the generator's own solver.
   *  - Bounded: well under 2 s for any config inside configSchema (deterministic node budget, not a clock).
   *  - Need not be optimal. For "winning strategy" games (Tetris target lines, 2048 target, Block Fit score,
   *    Tower height...) it is the bot that plays the seeded sequence to the target; the generator must make sure
   *    that bot reaches it for the seed it generated (verify at generation, adjust/fallback otherwise).
   * Shown in the playground and the admin preview as "Tự giải" (animated replay).
   */
  solve?(puzzle: P, config: C): M[] | null;
  /**
   * DIFFICULTY DIAL (owner, 2026-12-04; scale + rules in src/shared/difficulty.ts and docs/DIFFICULTY.md §9): a full,
   * valid config (passes configSchema) for a target level 1..150. Pure, deterministic (no rng: same level → same
   * config), monotone (harder knobs never ease as the level rises), and `fromLevel(PRESET_LEVEL[d])` ≈ `presets[d]`.
   * 101..150 = "Siêu khó", towards the configSchema bounds, and every generated puzzle must stay solvable.
   */
  fromLevel?(level: number): C;
  /**
   * Expected solve time in seconds of a TYPICAL player (not the best) for this config, before the platform's safety
   * buffer (difficulty.ts planTimeLimit adds 50-100 % by tier). Pure, cheap (no generate), non-decreasing along
   * fromLevel. Calibrated so the easy preset is ~30-60 s and expert ~180-300 s (CLAUDE.md preset balance).
   */
  estimateSolveSec?(config: C): number;
}

export interface DifficultyReport {
  /** optimal (or estimated) number of moves to solve */
  par?: number;
  /** true when `par` is proven optimal (exhaustive search), false when estimated */
  exact?: boolean;
  /** normalized difficulty estimate on the DIAL scale (src/shared/difficulty.ts): ~1..100, up to 150 for "Siêu khó"
   *  configs; analyze(generate(fromLevel(L))).score should land near L. Shown as "Độ khó ước tính" for hand-edited
   *  configs. */
  score?: number;
  /** extra human-readable metrics (Vietnamese labels) */
  metrics?: Record<string, number | string>;
}

export interface SecretMode<C, P, S, M, V> {
  /** whether this config hides information (e.g. sort only with hiddenLayers; memory-match always) */
  isSecret(config: C): boolean;
  /**
   * Public projection of the current state: exactly what the player may see now, nothing more. Must be
   * JSON-serializable and small. Prefer the state's own shape with secret cells replaced by null, so a single
   * View renders both modes.
   */
  view(state: S, ctx: MoveContext<C, P>): V;
  /** default true: every player gets a different (equally hard) secret layout derived from their player id */
  perPlayer?: boolean;
  /**
   * Optional optimistic prediction used only for instant visual feedback while the server reply is in flight
   * (e.g. start a card flip, show the typed guess). Must work from the public view alone; the server view always
   * wins. Return null when nothing can be predicted.
   */
  predict?(view: V, move: M): V | null;
}

/** Admin config form field description (rendered generically by the admin room builder). */
export type ConfigField =
  | {key: string; label: string; kind: 'int'; min: number; max: number; step?: number; help?: string}
  | {key: string; label: string; kind: 'bool'; help?: string}
  | {key: string; label: string; kind: 'enum'; options: {value: string; label: string}[]; help?: string}
  | {key: string; label: string; kind: 'text'; maxLength: number; help?: string}
  | {key: string; label: string; kind: 'image'; help?: string} // jigsaw: R2 key of uploaded image
  /**
   * Pick one image of the curated, licensed stock library (jigsaw `stockCatalog()`); value = stock id, or null/absent
   * = seeded random pick. `topicKey`/`levelKey` name the config fields whose values pre-filter the grid; when
   * `sourceKey` is set and that field is not 'random', the picker is disabled.
   */
  | {key: string; label: string; kind: 'stock-image'; help?: string; topicKey?: string; levelKey?: string; sourceKey?: string};

export interface GameMeta {
  id: GameId;
  /** Vietnamese display name */
  name: string;
  /** one-line Vietnamese description shown in lobby / round intro */
  tagline: string;
  /** short how-to-play bullet list (Vietnamese) shown before the round starts */
  rules: string[];
  configFields: ConfigField[];
  /** true if the game needs per-frame time (tick moves): Tetris, Sequence Memory */
  realtime?: boolean;
  /** "Tạo ngẫu nhiên" traits for games not listed in the admin GAME_TRAITS table (imported games) */
  traits?: {category: 'reflex' | 'memory' | 'words' | 'logic' | 'build'; pace: 1 | 2 | 3};
}

export interface GameViewProps<C = unknown, P = unknown, S = unknown, M = unknown> {
  config: C;
  puzzle: P;
  state: S;
  /** submit a move; the harness validates via engine.apply, records and streams it */
  onMove: (move: M) => void;
  /** spectator / replay mode: render only, ignore input */
  readOnly?: boolean;
  /** remaining time for the round, ms (may be undefined in playground) */
  timeLeftMs?: number;
  /**
   * Server-synced play time of the CURRENT ATTEMPT in ms (since round start, or since the player's last restart;
   * minus pauses): the SAME clock the server passes to `validateTiming` as `elapsedMs` (ShardDO attemptElapsedMs).
   * It goes back to ~0 after a restart. Use it to stamp time-carrying moves (e.g. `{t:'hide', ms}`) so they agree
   * with the server after a reload or on a new tab. Sampled on render; re-read it when sending a move.
   * Undefined in the playground, where the View may fall back to a local clock.
   */
  elapsedMs?: number;
  /** status computed by the harness after the last move (in secret mode: the status sent by the server) */
  status: GameStatus;
  /**
   * Secret mode only (see GameEngine.secret): `puzzle` is the initial public view, `state` is the latest public
   * view from the server (type V), and `pendingMove` is the move awaiting the server reply (null when idle).
   */
  isSecret?: boolean;
  pendingMove?: M | null;
}

export interface GameModule<C = any, P = any, S = any, M = any> {
  engine: GameEngine<C, P, S, M>;
  meta: GameMeta;
  View: ComponentType<GameViewProps<C, P, S, M>>;
}

/** Helper for engines to replay a full move log (used by server validation + spectator catch-up). */
export function replay<C, P, S, M>(
  engine: GameEngine<C, P, S, M>,
  config: C,
  puzzle: P,
  moves: readonly M[],
): {state: S; invalidAt: number | null} {
  let state = engine.init(puzzle, config);
  const ctx = {config, puzzle};
  for (let i = 0; i < moves.length; i++) {
    const next = engine.apply(state, moves[i]!, ctx);
    if (next === null) return {state, invalidAt: i};
    state = next;
  }
  return {state, invalidAt: null};
}
