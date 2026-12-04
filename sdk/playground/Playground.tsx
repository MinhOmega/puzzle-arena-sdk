// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * SDK playground: play a module from src/games/<id>/ locally, the way the platform hosts it.
 *
 *   /dev/<id>?difficulty=easy|medium|hard|expert   preset (default medium)
 *   /dev/<id>?level=1..150                         engine.fromLevel(level) instead of a preset
 *   /dev/<id>?seed=abc                             puzzle seed "<seed>/<difficulty|L<level>>" (default dev-seed-1)
 *   /dev/<id>?ro=1                                 spectator (readOnly) board sharing the same state
 *   /dev/<id>?phone=1                              360×640 phone frame (an iframe of ?embed=1)
 *
 * Not simulated here: secret mode (the server-assisted protocol). `game:check` runs the secret-mode checks.
 */
import {useCallback, useEffect, useMemo, useRef, useState, type ComponentType} from 'react';
import {VStack} from '@astryxdesign/core/VStack';
import {HStack} from '@astryxdesign/core/HStack';
import {Heading} from '@astryxdesign/core/Heading';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Banner} from '@astryxdesign/core/Banner';
import {TextInput} from '@astryxdesign/core/TextInput';
import {Switch} from '@astryxdesign/core/Switch';
import {Badge} from '@astryxdesign/core/Badge';
import {Card} from '@astryxdesign/core/Card';
import {DIFFICULTIES, type Difficulty, type GameModule, type GameStatus, type GameViewProps} from '../../src/shared/game-contract';
import {LEVEL_MAX, LEVEL_MIN, clampLevel, planTimeLimit} from '../../src/shared/difficulty';
import {createRng} from '../../src/shared/rng';

const LOADERS = import.meta.glob<{default: GameModule}>('../../src/games/*/index.ts');
const ID_OF = (path: string) => /\/src\/games\/([^/]+)\/index\.ts$/.exec(path)?.[1] ?? path;
const GAMES = Object.fromEntries(Object.entries(LOADERS).map(([p, load]) => [ID_OF(p), load]));
const DIFF_LABEL: Record<Difficulty, string> = {easy: 'Dễ', medium: 'Vừa', hard: 'Khó', expert: 'Chuyên gia'};

function query() {
  const q = new URLSearchParams(location.search);
  const d = q.get('difficulty');
  const lv = Number(q.get('level'));
  return {
    difficulty: (DIFFICULTIES as readonly string[]).includes(d ?? '') ? (d as Difficulty) : 'medium',
    level: Number.isFinite(lv) && lv >= LEVEL_MIN ? clampLevel(lv) : null,
    seed: q.get('seed') || 'dev-seed-1',
    ro: q.get('ro') === '1',
    phone: q.get('phone') === '1',
    embed: q.get('embed') === '1',
  };
}

function setQuery(entries: Record<string, string | null>) {
  const u = new URL(location.href);
  for (const [k, v] of Object.entries(entries)) {
    if (v === null) u.searchParams.delete(k);
    else u.searchParams.set(k, v);
  }
  history.replaceState(null, '', u);
}

export function Playground() {
  const id = /^\/dev\/([^/?#]+)/.exec(location.pathname)?.[1] ?? null;
  const [mod, setMod] = useState<GameModule | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    const load = GAMES[id];
    if (!load) return setErr(`Không có src/games/${id}/index.ts`);
    load().then(
      (m) => setMod(m.default),
      (e: unknown) => setErr(String(e)),
    );
  }, [id]);
  const ids = Object.keys(GAMES).sort();
  if (query().embed) return <VStack padding={2} hAlign="center">{mod && <Session mod={mod} embed />}</VStack>;
  return (
    <VStack gap={4} padding={3} hAlign="center" width="100%" style={{overflowX: 'clip'}}>
      <HStack gap={2} wrap="wrap" hAlign="center">
        {ids.length === 0 && <Text color="secondary">Chưa có game nào: chạy `npm run game:new -- &lt;namespace&gt;--&lt;game&gt; "Tên"`.</Text>}
        {ids.map((g) => (
          <Button key={g} label={g} size="sm" variant={g === id ? 'primary' : 'ghost'} onClick={() => (location.href = `/dev/${g}`)} />
        ))}
      </HStack>
      {err && <Banner status="error" title="Không tải được game" description={err} />}
      {mod && <Session key={id} mod={mod} />}
    </VStack>
  );
}

function Session({mod, embed = false}: {mod: GameModule; embed?: boolean}) {
  const [init] = useState(query);
  const {engine, meta} = mod;
  const [difficulty, setDifficulty] = useState<Difficulty>(init.difficulty);
  const [level, setLevel] = useState<number | null>(engine.fromLevel ? init.level : null);
  const [seed, setSeed] = useState(init.seed);
  const [ro, setRo] = useState(init.ro);
  const [phone, setPhone] = useState(init.phone);
  const [attempt, setAttempt] = useState(0);

  const config = useMemo(() => (level !== null && engine.fromLevel ? engine.fromLevel(level) : engine.presets[difficulty]), [engine, level, difficulty]);
  const fullSeed = `${seed}/${level !== null ? `L${level}` : difficulty}`;
  const built = useMemo(() => {
    try {
      const puzzle = engine.generate(config, createRng(fullSeed));
      return {puzzle, report: engine.analyze?.(puzzle, config) ?? null, error: null};
    } catch (e) {
      return {puzzle: null, report: null, error: e instanceof Error ? e.message : String(e)};
    }
  }, [engine, config, fullSeed]);
  const secret = !!engine.secret?.isSecret(config);

  useEffect(() => {
    if (!embed) setQuery({difficulty, level: level === null ? null : String(level), seed});
  }, [difficulty, level, seed, embed]);

  const board =
    built.error !== null ? (
      <Banner status="error" title="generate() lỗi" description={built.error} />
    ) : (
      <Board key={`${fullSeed}|${attempt}|${JSON.stringify(config)}`} mod={mod} config={config} puzzle={built.puzzle} ro={ro && !embed} solver={!embed} />
    );
  if (embed) return board;

  const phoneSrc = (() => {
    const u = new URL(location.href);
    u.searchParams.set('embed', '1');
    ['phone', 'ro'].forEach((k) => u.searchParams.delete(k));
    return `${u.pathname}${u.search}`;
  })();
  const est = engine.estimateSolveSec?.(config);

  return (
    <VStack gap={3} hAlign="center" width="100%" style={{maxWidth: '100%'}}>
      <HStack gap={2} vAlign="center" wrap="wrap" hAlign="center">
        <Heading level={2}>{meta.name}</Heading>
        <Badge label={`v${engine.version}`} />
        {secret && <Badge variant="info" label="Chế độ bí mật: chưa mô phỏng ở đây" />}
      </HStack>
      <Text color="secondary">{meta.tagline}</Text>
      <Card width="100%" padding={3} style={{maxWidth: '100%', boxSizing: 'border-box'}}>
        <VStack gap={3}>
          <HStack gap={2} wrap="wrap" vAlign="end" style={{minWidth: 0}}>
            {DIFFICULTIES.map((d) => (
              <Button
                key={d}
                size="sm"
                label={DIFF_LABEL[d]}
                variant={level === null && d === difficulty ? 'primary' : 'secondary'}
                onClick={() => {
                  setDifficulty(d);
                  setLevel(null);
                }}
              />
            ))}
            {engine.fromLevel && (
              <TextInput
                label={`Mức ${LEVEL_MIN}–${LEVEL_MAX}`}
                size="sm"
                value={level === null ? '' : String(level)}
                onChange={(v) => setLevel(v.trim() === '' || !Number.isFinite(Number(v)) ? null : clampLevel(Number(v)))}
              />
            )}
            <TextInput label="Seed" size="sm" value={seed} onChange={setSeed} />
            <Button label="Chơi lại" onClick={() => setAttempt((a) => a + 1)} />
          </HStack>
          <HStack gap={4} wrap="wrap">
            <Switch label="Bàn khán giả (readOnly)" value={ro} onChange={(v) => (setRo(v), setQuery({ro: v ? '1' : null}))} />
            <Switch label="Khung điện thoại 360×640" value={phone} onChange={(v) => (setPhone(v), setQuery({phone: v ? '1' : null}))} />
          </HStack>
          <Text type="supporting" color="secondary">
            {[
              built.report?.par !== undefined ? `Tối thiểu ${built.report.par} nước${built.report.exact ? '' : ' (ước tính)'}` : null,
              built.report?.score !== undefined ? `Độ khó ${Math.round(built.report.score)}` : null,
              est !== undefined ? `Ước tính ${Math.round(est)} s · giới hạn ${planTimeLimit(est, level ?? 40).timeLimitSec} s` : null,
              ...Object.entries(built.report?.metrics ?? {}).map(([k, v]) => `${k}: ${v}`),
            ]
              .filter(Boolean)
              .join(' · ') || 'engine.analyze / estimateSolveSec chưa có'}
          </Text>
        </VStack>
      </Card>
      {phone && (
        <iframe
          key={`${phoneSrc}|${attempt}`}
          src={phoneSrc}
          title="Bàn chơi trên điện thoại 360×640"
          width={360}
          height={640}
          style={{maxWidth: '100%', border: 'var(--border-width) solid var(--color-border-emphasized)', borderRadius: 'var(--radius-4)', background: 'var(--color-background)'}}
        />
      )}
      {board}
    </VStack>
  );
}

interface BoardProps {
  mod: GameModule;
  config: unknown;
  puzzle: unknown;
  ro: boolean;
  solver: boolean;
}

function Board({mod, config, puzzle, ro, solver}: BoardProps) {
  const {engine} = mod;
  const View = mod.View as ComponentType<GameViewProps>;
  const ctx = useMemo(() => ({config, puzzle}), [config, puzzle]);
  const [state, setState] = useState(() => engine.init(puzzle, config));
  const [moves, setMoves] = useState(0);
  const [rejected, setRejected] = useState(0);
  const status: GameStatus = useMemo(() => engine.status(state, ctx), [engine, state, ctx]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const [startedAt] = useState(() => performance.now());
  const [now, setNow] = useState(startedAt);
  const [doneAt, setDoneAt] = useState<number | null>(null);
  useEffect(() => {
    if (status.done && doneAt === null) setDoneAt(performance.now());
  }, [status.done, doneAt]);
  useEffect(() => {
    if (doneAt !== null) return;
    const t = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(t);
  }, [doneAt]);
  const elapsedMs = Math.round((doneAt ?? now) - startedAt);

  const onMove = useCallback(
    (move: unknown) => {
      const parsed = engine.moveSchema.safeParse(move);
      const next = parsed.success ? engine.apply(stateRef.current, parsed.data, ctx) : null;
      if (next === null) return setRejected((r) => r + 1);
      stateRef.current = next;
      setState(next);
      setMoves((m) => m + 1);
    },
    [engine, ctx],
  );

  // "Tự giải": replay engine.solve() from the start, one move per 250 ms (the View is read-only meanwhile)
  const [solving, setSolving] = useState(false);
  const [solveMsg, setSolveMsg] = useState<string | null>(null);
  useEffect(() => {
    if (!solving) return;
    const plan = engine.solve?.(puzzle, config) ?? null;
    if (!plan) {
      setSolving(false);
      setSolveMsg('solve() trả về null');
      return;
    }
    let s = engine.init(puzzle, config);
    setState(s);
    setMoves(0);
    let i = 0;
    const t = setInterval(() => {
      if (i >= plan.length) {
        clearInterval(t);
        setSolving(false);
        setSolveMsg(`${plan.length} nước, ${engine.status(s, ctx).done ? 'đã giải xong' : 'CHƯA giải xong: solve() sai'}`);
        return;
      }
      const next = engine.apply(s, plan[i++], ctx);
      if (next === null) {
        clearInterval(t);
        setSolving(false);
        setSolveMsg(`nước ${i} của solve() bị apply() từ chối`);
        return;
      }
      s = next;
      setState(next);
      setMoves(i);
    }, 250);
    return () => clearInterval(t);
  }, [solving, engine, puzzle, config, ctx]);

  const props: GameViewProps = {config, puzzle, state, onMove, status, elapsedMs};
  return (
    <VStack gap={3} hAlign="center" width="100%">
      <HStack gap={2} wrap="wrap" vAlign="center" hAlign="center">
        <Text type="supporting">
          {`${moves} nước · ${(status.progress * 100).toFixed(0)}% · điểm ${status.score} · ${Math.floor(elapsedMs / 1000)} s${rejected ? ` · ${rejected} nước bị từ chối` : ''}`}
        </Text>
        {status.done && <Badge variant="success" label="Hoàn thành" />}
        {status.failed && <Badge variant="error" label="Thất bại" />}
        {solver && engine.solve && <Button size="sm" variant="secondary" label={solving ? 'Đang giải…' : 'Tự giải'} isDisabled={solving} onClick={() => (setSolveMsg(null), setSolving(true))} />}
        {solveMsg && <Text type="supporting" color="secondary">{solveMsg}</Text>}
      </HStack>
      {/* BoardFrame caps the board at --pa-board-cap (the host column); the page has spacing-3 padding per side */}
      <HStack gap={6} wrap="wrap" hAlign="center" vAlign="start" style={{['--pa-board-cap' as string]: 'calc(100vw - 4 * var(--spacing-3))'}}>
        <View {...props} readOnly={solving || undefined} />
        {ro && <View {...props} onMove={() => {}} readOnly />}
      </HStack>
    </VStack>
  );
}
