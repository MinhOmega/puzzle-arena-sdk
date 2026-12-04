// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {VStack} from '@astryxdesign/core/VStack';
import {Text} from '@astryxdesign/core/Text';
import type {GameViewProps} from '../../shared/game-contract';
import {BoardFrame} from '../_kit/BoardFrame';
import {PIECE_SYMBOLS, colorAt} from '../_kit/palette';
import {homeRow, homeTable, tilesHome, type HomeConfig, type HomeMove, type HomePuzzle, type HomeState} from './engine';

type Props = GameViewProps<HomeConfig, HomePuzzle, HomeState, HomeMove>;

/** SVG user units per cell. The viewBox scales them to the BoardFrame: these are NOT CSS pixels. */
const CELL = 10;
const GAP = 0.6;

/**
 * Board CSS, scoped by the `ht-` prefix. Motion = transform/opacity only, durations and easing from tokens,
 * and everything is switched off under prefers-reduced-motion.
 */
const CSS = `
.ht-tile{transform-box:fill-box;transform-origin:center;transition:transform var(--duration-fast) var(--ease-standard)}
.ht-sel{transform:scale(.9)}
.ht-pop{animation:ht-pop var(--duration-medium) var(--ease-entrance) both}
@keyframes ht-pop{0%{transform:scale(.8);opacity:.4}100%{transform:scale(1);opacity:1}}
.ht-ring{opacity:0;transition:opacity var(--duration-fast) var(--ease-standard)}
.ht-cell:focus-visible .ht-ring{opacity:1}
@media (prefers-reduced-motion:reduce){.ht-tile{transition:none}.ht-pop{animation:none}.ht-ring{transition:none}}
`;

export function HomeTilesView({puzzle, state, onMove, readOnly}: Props) {
  const {rows, cols} = puzzle;
  const n = rows * cols;
  const home = homeTable(rows, cols, puzzle.order);
  const atHome = tilesHome(state.tiles, home);

  // local UI state only: the selection is not a move, so it is never sent to the server
  const [sel, setSel] = useState<number | null>(null);
  const [focus, setFocus] = useState(0);
  const cellRefs = useRef<(SVGGElement | null)[]>([]);

  // "pop" the two tiles the local player just swapped (keyed by the move count, so spectators see no stale pop)
  const lastSwap = useRef<{cells: [number, number]; key: number} | null>(null);
  const [popped, setPopped] = useState<{cells: [number, number]; key: number} | null>(null);
  useEffect(() => {
    setPopped(lastSwap.current && lastSwap.current.key === state.moves ? lastSwap.current : null);
    if (state.moves === 0) setSel(null); // restart
  }, [state.moves]);

  const pick = (i: number) => {
    if (readOnly) return;
    if (sel === null) return setSel(i);
    if (sel === i) return setSel(null);
    lastSwap.current = {cells: [sel, i], key: state.moves + 1};
    setSel(null);
    onMove({a: sel, b: i});
  };

  // keyboard: arrows move the focus (roving tabindex), Enter/Space picks, Escape clears the selection
  const onKey = (e: KeyboardEvent, i: number) => {
    const r = Math.floor(i / cols), c = i % cols;
    const to: Record<string, number> = {
      ArrowLeft: r * cols + ((c + cols - 1) % cols),
      ArrowRight: r * cols + ((c + 1) % cols),
      ArrowUp: ((r + rows - 1) % rows) * cols + c,
      ArrowDown: ((r + 1) % rows) * cols + c,
    };
    if (e.key in to) {
      e.preventDefault();
      setFocus(to[e.key]!);
      cellRefs.current[to[e.key]!]?.focus();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      pick(i);
    } else if (e.key === 'Escape') {
      setSel(null);
    }
  };

  const inner = CELL - GAP * 2;
  return (
    <VStack gap={3} hAlign="center" width="100%">
      <Text type="supporting" color="secondary" justify="center">
        Thứ tự đích: {puzzle.order === 'snake' ? 'rắn lượn (hàng chẵn đi ngược lại)' : 'theo hàng, trái sang phải'}
      </Text>
      <Text type="supporting" color="secondary" justify="center" hasTabularNumbers>
        Về chỗ {atHome}/{n} · Lượt {state.moves} · Tối thiểu {puzzle.par}
      </Text>
      <BoardFrame aspect={cols / rows}>
        <svg viewBox={`0 0 ${cols * CELL} ${rows * CELL}`} width="100%" height="100%" role="group" aria-label={`Bàn ${rows}×${cols}`} style={{display: 'block'}}>
          <style>{CSS}</style>
          {state.tiles.map((v, i) => {
            const x = (i % cols) * CELL + GAP, y = Math.floor(i / cols) * CELL + GAP;
            const row = homeRow(v, cols);
            const ok = home[v] === i;
            const isSel = sel === i;
            const pop = popped?.cells.includes(i);
            return (
              <g
                key={i}
                ref={(el) => {
                  cellRefs.current[i] = el;
                }}
                className="ht-cell"
                role="button"
                aria-pressed={isSel}
                aria-label={`Ô hàng ${Math.floor(i / cols) + 1} cột ${(i % cols) + 1}: số ${v + 1}${ok ? ', đúng chỗ' : ''}`}
                tabIndex={readOnly ? undefined : i === focus ? 0 : -1}
                onClick={readOnly ? undefined : () => pick(i)}
                onKeyDown={readOnly ? undefined : (e) => onKey(e, i)}
                onFocus={() => setFocus(i)}
                style={{cursor: readOnly ? 'default' : 'pointer', outline: 'none'}}
              >
                {/* remount on each swap so the pop animation replays */}
                <g key={pop ? `p${popped!.key}` : 'idle'} className={`ht-tile${isSel ? ' ht-sel' : ''}${pop ? ' ht-pop' : ''}`}>
                  <rect
                    x={x}
                    y={y}
                    width={inner}
                    height={inner}
                    rx={CELL * 0.14}
                    style={{
                      fill: 'var(--color-background-card)',
                      stroke: isSel ? 'var(--color-accent)' : ok ? 'var(--color-success)' : 'var(--color-border-emphasized)',
                      strokeWidth: isSel ? CELL * 0.08 : CELL * 0.04,
                    }}
                  />
                  {puzzle.rowColours && (
                    <>
                      {/* colour band + symbol of the home row: never colour alone (colour-blind players) */}
                      <rect x={x} y={y} width={inner} height={inner * 0.2} rx={CELL * 0.1} style={{fill: colorAt(row)}} />
                      <text x={x + inner * 0.84} y={y + inner * 0.82} textAnchor="middle" dominantBaseline="central" style={{fontSize: CELL * 0.22, fill: colorAt(row)}}>
                        {PIECE_SYMBOLS[row % PIECE_SYMBOLS.length]}
                      </text>
                    </>
                  )}
                  {ok && (
                    <text x={x + inner * 0.16} y={y + inner * 0.82} textAnchor="middle" dominantBaseline="central" style={{fontSize: CELL * 0.22, fill: 'var(--color-success)'}}>
                      ✓
                    </text>
                  )}
                  <text
                    x={x + inner / 2}
                    y={y + inner * 0.55}
                    textAnchor="middle"
                    dominantBaseline="central"
                    style={{fontSize: CELL * 0.4, fontWeight: 'var(--font-weight-semibold)', fill: 'var(--color-text-primary)'}}
                  >
                    {v + 1}
                  </text>
                </g>
                <rect className="ht-ring" x={x - GAP / 2} y={y - GAP / 2} width={inner + GAP} height={inner + GAP} rx={CELL * 0.16} style={{fill: 'none', stroke: 'var(--focus-outline-color)', strokeWidth: CELL * 0.06}} />
              </g>
            );
          })}
        </svg>
      </BoardFrame>
    </VStack>
  );
}
