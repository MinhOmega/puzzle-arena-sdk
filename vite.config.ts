// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';

// `npm run dev` → http://localhost:5173/dev/<id>: the SDK playground (sdk/playground) for src/games/<id>/
export default defineConfig({
  root: 'sdk/playground',
  plugins: [react()],
  appType: 'spa',
  server: {fs: {allow: ['../..']}},
  build: {outDir: '../../dist', emptyOutDir: true},
});
