import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import '@fontsource-variable/inter';
import '@fontsource-variable/manrope';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import './styles/global.css';

// Slow moments in this window go into Runway's log (Settings > Show log),
// with the screen that was open, so a freeze can be traced afterwards.
try {
  let lastSent = 0;
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) {
      if (e.duration < 300 || Date.now() - lastSent < 1000) continue;
      lastSent = Date.now();
      const screen = document.querySelector('.topbar .active, .topbar [aria-current="page"]')?.textContent?.trim() ?? '';
      window.runway?.diagnostics?.appendDiagLog?.(`window busy ${Math.round(e.duration)} ms${screen ? ` (on ${screen})` : ''}`);
    }
  }).observe({ entryTypes: ['longtask'] });
} catch { /* not supported */ }

const root = createRoot(document.getElementById('root')!);
root.render(<App />);
