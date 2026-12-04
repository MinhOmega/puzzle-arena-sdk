// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import type {ReactNode} from 'react';
import {Card} from '@astryxdesign/core/Card';
import {AspectRatio} from '@astryxdesign/core/AspectRatio';

/**
 * Standard board container for every game. It:
 *  - sizes the board to fit the viewport (phone portrait → desktop) while keeping `aspect` (w/h); the height budget
 *    is `var(--pa-board-max-h, 68vh)` (set by the player harness),
 *  - marks the element with `data-board-root` so the platform can normalize pointer coords to 0..1
 *    (heatmaps + spectator cursor replay work identically on every screen size).
 * Render your SVG/canvas board as the child; fill 100% width/height.
 */
export function BoardFrame({aspect, children, maxWidth = '94vw'}: {aspect: number; children: ReactNode; maxWidth?: string}) {
  // width such that height (= width / aspect) also fits the max board height. The player harness sets
  // --pa-board-max-h to the viewport minus its measured chrome (header, HUD, the game's own controls); other hosts
  // (/dev, admin preview, spectators) keep the 68vh default.
  // `--pa-board-cap` caps it at the host column (px, measured by the host: player harness, SpectatorView, playground;
  // FitBox uses 94vw): without it a wide board (e.g. 13 sort tubes in one row) sized from the height budget overflowed
  // a narrower column and was clipped on both sides. NO percentages here: View roots are usually shrink-to-fit
  // (VStack hAlign=center), where `100%` resolves against the SVG's min-content width and collapses the board.
  const width = `min(var(--pa-board-cap, 94vw), ${maxWidth}, calc(var(--pa-board-max-h, 68vh) * ${aspect}))`;
  return (
    <Card width={width} padding={2} elevation="low">
      <AspectRatio ratio={aspect} data-board-root="" style={{touchAction: 'none', userSelect: 'none'}}>
        {children}
      </AspectRatio>
    </Card>
  );
}
