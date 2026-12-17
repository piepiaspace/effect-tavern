/**
 * Default design tokens injected into `@layer tavern.tokens` when the host does not supply
 * custom theme tokens (e.g. `tavern card dev` or standalone preview).
 */
export const DEFAULT_TAVERN_TOKENS_CSS = `:root {
  color-scheme: light dark;
  --surface-0: light-dark(#f9f9f7, #0b0b0b);
  --surface-1: light-dark(#fcfcfb, #151515);
  --surface-2: light-dark(#ffffff, #1a1a19);
  --surface-3: light-dark(#ffffff, #20201f);
  --ink: light-dark(#151515, #f5f5f5);
  --ink-2: light-dark(#525252, #a3a3a3);
  --ink-3: light-dark(#737373, #858585);
  --alpha-1: light-dark(rgb(20 20 20 / 0.05), rgb(255 255 255 / 0.05));
  --alpha-2: light-dark(rgb(20 20 20 / 0.1), rgb(255 255 255 / 0.09));
  --alpha-3: light-dark(rgb(20 20 20 / 0.2), rgb(255 255 255 / 0.18));
  --alpha-4: light-dark(rgb(20 20 20 / 0.35), rgb(255 255 255 / 0.3));
  --line: var(--alpha-2);
  --line-strong: var(--alpha-3);
  --fill: var(--alpha-2);
  --fill-hover: light-dark(rgb(20 20 20 / 0.14), rgb(255 255 255 / 0.14));
  --primary: var(--ink);
  --primary-ink: var(--surface-1);
  --brand: light-dark(#b84d27, #e87a4f);
  --ok: light-dark(#1f7a3f, #4ade80);
  --ok-soft: light-dark(rgb(31 122 63 / 0.22), rgb(74 222 128 / 0.25));
  --warn: light-dark(#b45309, #fbbf24);
  --warn-soft: light-dark(rgb(217 119 6 / 0.12), rgb(251 191 36 / 0.14));
  --danger: light-dark(#dc2626, #f87171);
  --danger-soft: light-dark(rgb(220 38 38 / 0.18), rgb(248 113 113 / 0.22));
  --info: light-dark(#1d4ed8, #93c5fd);
  --info-soft: light-dark(rgb(37 99 235 / 0.12), rgb(96 165 250 / 0.16));
  --violet: light-dark(#6d28d9, #c4b5fd);
  --violet-soft: light-dark(rgb(124 58 237 / 0.12), rgb(167 139 250 / 0.16));
  --radius-sm: 4px;
  --radius: 8px;
  --radius-card: 12px;
  --radius-pill: 999px;
  --font-sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-prose: "Iowan Old Style", "Palatino Linotype", Georgia, serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --text-xs: 11px;
  --text-sm: 12.5px;
  --text-body: 14px;
  --text-lg: 16px;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --dur-1: 120ms;
  --dur-2: 200ms;
  --dur-3: 320ms;
  --dur-4: 480ms;
  --ease: cubic-bezier(0.22, 1, 0.36, 1);
}`

/**
 * Minimal baseline applied ONLY to HTML fragment views (where the host synthesizes the outer
 * `<!doctype html><html><body>` wrapper). Full author HTML documents are never given this reset.
 */
export const FRAGMENT_BASE_CSS = `@layer tavern.tokens, tavern.base;

@layer tavern.base {
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--ink);
    font: var(--text-body, 14px) / 1.45 var(--font-sans, system-ui, sans-serif);
    -webkit-font-smoothing: antialiased;
  }
  button, a, summary, [role="button"] {
    touch-action: manipulation;
  }
}`
