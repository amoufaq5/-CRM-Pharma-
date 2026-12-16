/**
 * Tab icons: 24×24, stroked in `currentColor`, so the tab's colour is the icon's colour.
 * Inline rather than a sprite file, because the service worker precaches a fixed list of
 * files and an icon set is not worth a sixth.
 *
 * Add one here rather than in an area when two areas could use it.
 */
const svg = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" focusable="false">${paths}</svg>`;

export const icons = {
  home: svg(`<path d="M3 11.5 12 4l9 7.5"/><path d="M5.5 10v9.5h13V10"/>`),
  accounts: svg(`<circle cx="9" cy="8" r="3.2"/><path d="M3.5 19.5c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><path d="M15.5 5.2a3 3 0 0 1 0 5.6M17.5 14.6c1.7.6 2.7 2.4 3 4.9"/>`),
  samples: svg(`<path d="M3.5 8 12 3.5 20.5 8v8L12 20.5 3.5 16Z"/><path d="M3.5 8 12 12.5 20.5 8M12 12.5v8"/>`),
  sync: svg(`<path d="M19.5 9A8 8 0 0 0 5 7.5M4.5 4v3.5H8"/><path d="M4.5 15a8 8 0 0 0 14.5 1.5M19.5 20v-3.5H16"/>`),
  more: svg(`<circle cx="5.5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/><circle cx="18.5" cy="12" r="1.4"/>`),
} as const;
