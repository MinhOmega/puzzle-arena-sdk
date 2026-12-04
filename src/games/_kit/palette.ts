// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Puzzle content colors (balls, liquids, flows...). Always reference theme tokens so light/dark
 * themes stay consistent. Index 0..11. Pair color with SHAPE/SYMBOL (PIECE_SYMBOLS) for color-blind players.
 */
export const PIECE_COLORS = [
  'var(--color-data-categorical-red)',
  'var(--color-data-categorical-blue)',
  'var(--color-data-categorical-green)',
  'var(--color-background-yellow)', // bright yellow in light+dark (icon-yellow is dark olive in butter)
  'var(--color-data-categorical-purple)',
  'var(--color-data-categorical-orange)',
  'var(--color-data-categorical-cyan)',
  'var(--color-data-categorical-pink)',
  'var(--color-data-categorical-teal)',
  'var(--color-data-categorical-brown)',
  'var(--color-data-categorical-indigo)',
  'var(--color-data-neutral)',
] as const;

export const PIECE_SYMBOLS = ['●', '■', '▲', '◆', '★', '✚', '⬟', '♥', '☾', '✦', '⬢', '✖'] as const;

export const colorAt = (i: number) => PIECE_COLORS[((i % PIECE_COLORS.length) + PIECE_COLORS.length) % PIECE_COLORS.length]!;
