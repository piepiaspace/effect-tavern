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
 * Opt-in `.tv-*` cheat-kit stylesheet layered under `@layer tavern.tokens, tavern.base, tavern.kit`.
 * Unlayered author CSS unconditionally overrides every rule here without `!important`.
 */
export const TAVERN_KIT_CSS = `@layer tavern.tokens, tavern.base, tavern.kit;

@layer tavern.base {
  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body {
    margin: 0;
    padding: 0;
    background: transparent;
    color: var(--ink);
    font: var(--text-body, 14px) / 1.45 var(--font-sans, system-ui, sans-serif);
    -webkit-font-smoothing: antialiased;
    interpolate-size: allow-keywords;
  }
}

@layer tavern.kit {
  .tv-card {
    background: var(--surface-2);
    color: var(--ink);
    border-radius: var(--radius-card, 12px);
    box-shadow: inset 0 0 0 1px var(--line);
    padding: var(--space-3, 12px) var(--space-4, 16px);
  }
  .tv-glass {
    background: color-mix(in oklab, var(--surface-2) 82%, transparent);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
    color: var(--ink);
    border-radius: var(--radius-card, 12px);
    box-shadow: inset 0 0 0 1px var(--line);
    padding: var(--space-3, 12px) var(--space-4, 16px);
  }
  .tv-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2, 8px);
  }
  .tv-stack {
    display: flex;
    flex-direction: column;
    gap: var(--space-2, 8px);
  }
  .tv-fold {
    border-radius: var(--radius, 8px);
    background: var(--surface-1);
    box-shadow: inset 0 0 0 1px var(--line);
    padding: var(--space-2, 8px) var(--space-3, 12px);
  }
  .tv-fold > summary {
    list-style: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2, 8px);
    font-size: var(--text-sm, 12.5px);
    color: var(--ink-2);
    user-select: none;
  }
  .tv-fold > summary::-webkit-details-marker { display: none; }
  .tv-fold > summary::after {
    content: "";
    width: 6px;
    height: 6px;
    border-right: 1.5px solid currentColor;
    border-bottom: 1.5px solid currentColor;
    transform: rotate(-45deg);
    transition: transform var(--dur-2, 200ms) var(--ease, ease);
    opacity: 0.7;
  }
  .tv-fold[open] > summary::after { transform: rotate(45deg); }
  .tv-meter {
    position: relative;
    height: 6px;
    border-radius: var(--radius-pill, 999px);
    background: var(--alpha-2);
    overflow: hidden;
  }
  .tv-meter::after {
    content: "";
    display: block;
    height: 100%;
    width: calc(clamp(0, var(--ratio, 0), 1) * 100%);
    border-radius: inherit;
    background: var(--ink);
    transition: width var(--dur-3, 320ms) var(--ease, ease);
  }
  .tv-meter[data-tone="ok"]::after { background: var(--ok); }
  .tv-meter[data-tone="warn"]::after { background: var(--warn); }
  .tv-meter[data-tone="danger"]::after { background: var(--danger); }
  .tv-meter[data-tone="brand"]::after { background: var(--brand); }
  .tv-meter[data-tone="info"]::after { background: var(--info); }
  .tv-meter[data-tone="violet"]::after { background: var(--violet); }
  .tv-steps {
    display: flex;
    gap: 3px;
    align-items: center;
  }
  .tv-steps > * {
    flex: 1;
    height: 5px;
    border-radius: var(--radius-pill, 999px);
    background: var(--alpha-2);
    transition: background var(--dur-2, 200ms) var(--ease, ease);
  }
  .tv-steps > [data-active],
  .tv-steps > [aria-current="true"] { background: var(--ink); }
  .tv-kv {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3, 12px);
    font-variant-numeric: tabular-nums;
  }
  .tv-prose {
    font-family: var(--font-prose, Georgia, serif);
    line-height: 1.65;
  }
  .tv-muted { color: var(--ink-3); font-size: var(--text-sm, 12.5px); }
  .tv-mono { font-family: var(--font-mono, monospace); font-variant-numeric: tabular-nums; }
  .tv-chip, .tv-btn {
    appearance: none;
    border: 0;
    background: var(--fill);
    color: var(--ink);
    font: inherit;
    font-size: var(--text-sm, 12.5px);
    line-height: 1.25;
    padding: 5px 10px;
    border-radius: var(--radius-pill, 999px);
    cursor: pointer;
    transition: background var(--dur-1, 120ms) var(--ease, ease), transform var(--dur-1, 120ms) var(--ease, ease), opacity var(--dur-1, 120ms) var(--ease, ease);
  }
  .tv-btn { border-radius: var(--radius, 8px); }
  .tv-chip:hover:not(:disabled), .tv-btn:hover:not(:disabled) { background: var(--fill-hover); }
  .tv-chip:active:not(:disabled), .tv-btn:active:not(:disabled) { transform: scale(0.98); }
  .tv-chip:disabled, .tv-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .tv-btn[data-variant="primary"] { background: var(--primary); color: var(--primary-ink); }
  .tv-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: var(--radius-pill, 999px);
    font-size: var(--text-xs, 11px);
    line-height: 1.4;
    background: var(--alpha-1);
    color: var(--ink-2);
  }
  .tv-badge[data-tone="ok"] { background: var(--ok-soft); color: var(--ok); }
  .tv-badge[data-tone="warn"] { background: var(--warn-soft); color: var(--warn); }
  .tv-badge[data-tone="danger"] { background: var(--danger-soft); color: var(--danger); }
  .tv-badge[data-tone="info"] { background: var(--info-soft); color: var(--info); }
  .tv-badge[data-tone="violet"] { background: var(--violet-soft); color: var(--violet); }
  .tv-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 3px;
    border-radius: var(--radius, 8px);
    background: var(--alpha-1);
  }
  .tv-tabs > button {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--ink-2);
    font: inherit;
    font-size: var(--text-sm, 12.5px);
    padding: 4px 10px;
    border-radius: calc(var(--radius, 8px) - 2px);
    cursor: pointer;
    transition: background var(--dur-1, 120ms) var(--ease, ease), color var(--dur-1, 120ms) var(--ease, ease);
  }
  .tv-tabs > button[aria-selected="true"],
  .tv-tabs > button[data-active] {
    background: var(--surface-2);
    color: var(--ink);
    box-shadow: inset 0 0 0 1px var(--line);
  }
}`
