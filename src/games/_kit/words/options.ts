// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * Lightweight constants for the word games' meta/admin forms. Kept separate from ./index so that importing
 * game metadata (eagerly, e.g. by the room/admin screens) never pulls in the dictionary data.
 */
export const LANGUAGES = ['vi', 'en'] as const;
export type Language = (typeof LANGUAGES)[number];
export const LANGUAGE_OPTIONS = [
  {value: 'vi', label: 'Tiếng Việt'},
  {value: 'en', label: 'Tiếng Anh'},
];
export const TIER_COUNT = 4;
export const TIER_HELP = '1 = rất thông dụng … 4 = ít gặp hơn';
