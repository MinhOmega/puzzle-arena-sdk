// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import type {GameModule} from '../../shared/game-contract';
import {engine} from './engine';
import {meta} from './meta';
import {HomeTilesView} from './View';

const mod: GameModule = {engine, meta, View: HomeTilesView};
export default mod;
