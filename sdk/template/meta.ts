// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import type {GameMeta} from '../../shared/game-contract';
import {MAX_SIDE, MIN_SIDE} from './engine';

/**
 * Player- and admin-facing copy. Vietnamese only (docs/GAME-SDK.md §5): short name, one-sentence tagline,
 * 3–6 rules, and one configField per configSchema key with the same kind and bounds.
 */
export const meta: GameMeta = {
  id: 'example--home-tiles',
  name: 'Về Chỗ',
  tagline: 'Đổi chỗ hai ô bất kỳ để đưa mọi số về đúng vị trí.',
  rules: [
    'Chạm một ô để chọn, rồi chạm ô thứ hai để đổi chỗ hai ô. Chạm lại ô đang chọn để bỏ chọn.',
    'Thứ tự đích là theo hàng (1, 2, 3… từ trái sang phải) hoặc rắn lượn (hàng thứ hai, thứ tư… đi ngược lại). Thứ tự luôn ghi phía trên bàn.',
    'Vạch màu và ký hiệu trên ô cho biết hàng đích của số đó. Ô đã về đúng chỗ có dấu ✓.',
    'Thắng khi mọi số đều về đúng chỗ. "Tối thiểu" là số lần đổi ít nhất có thể.',
  ],
  configFields: [
    {key: 'rows', label: 'Số hàng', kind: 'int', min: MIN_SIDE, max: MAX_SIDE},
    {key: 'cols', label: 'Số cột', kind: 'int', min: MIN_SIDE, max: MAX_SIDE},
    {
      key: 'swaps',
      label: 'Số lần đổi tối thiểu',
      kind: 'int',
      min: 1,
      max: MAX_SIDE * MAX_SIDE - 1,
      help: 'Độ xáo trộn: số lần đổi chỗ ít nhất để giải, tối đa bằng số ô trừ 1.',
    },
    {
      key: 'order',
      label: 'Thứ tự đích',
      kind: 'enum',
      options: [
        {value: 'rows', label: 'Theo hàng'},
        {value: 'snake', label: 'Rắn lượn'},
      ],
      help: 'Rắn lượn: hàng thứ hai, thứ tư… xếp từ phải sang trái, khó hơn.',
    },
    {key: 'rowColours', label: 'Tô màu theo hàng đích', kind: 'bool', help: 'Gợi ý: vạch màu và ký hiệu cho biết hàng đích của mỗi số.'},
  ],
};
