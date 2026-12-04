// SPDX-FileCopyrightText: 2026 Vo Ngoc Quang Minh
// SPDX-License-Identifier: Apache-2.0

/**
 * SDK playground entry: Astryx Butter theme + Vietnamese component strings. Serves /dev/<id> for every module in
 * src/games/<id>/ (same URL scheme as the Puzzle Arena playground, so `preview_game` links work in both).
 */
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-butter/theme.css';
import '@astryxdesign/theme-butter/fonts.css';
import {StrictMode, useEffect, useState, type ReactNode} from 'react';
import {createRoot} from 'react-dom/client';
import {Theme} from '@astryxdesign/core/theme';
import {InternationalizationProvider} from '@astryxdesign/core/i18n';
import {butterTheme} from '@astryxdesign/theme-butter/built';
import {Playground} from './Playground';

function ViLocale({children}: {children: ReactNode}) {
  const [messages, setMessages] = useState<Record<string, never>>({});
  useEffect(() => {
    void import('@astryxdesign/core/locales/vi-VN.generated.js').then((m) => setMessages({'vi-VN': m.default} as never));
  }, []);
  return (
    <InternationalizationProvider locale="vi-VN" messages={messages}>
      {children}
    </InternationalizationProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Theme theme={butterTheme}>
      <ViLocale>
        <Playground />
      </ViLocale>
    </Theme>
  </StrictMode>,
);
