# Card Frontend Views (`ViewSpec` / Frontend Provider)

Source of truth: `packages/runtime/src/frontend/{schema,protocol,project,kit,document,dts}.ts`, `packages/client/src/frontend/{host,surfaces,shell-surfaces,preview-panel}.tsx`.

## Overview

A card's `views` run inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`). Views never reach any LLM. Because isolation is physical, authors write standard HTML, CSS, and JS/TypeScript (transpiled with `sucrase`), or drop in a full single-file `<!doctype html>` app built with Vite/React/Vue/Pixi.

- **Zero-view cards** remain fully playable through the host reader, `<Theater>`, and Readings page.
- **Native escape hatch**: players can always toggle "Native reading view" in the host top bar to suspend card frontends and return to native reading UI.

## Schema (`ViewSpec`)

```yaml
views:
  - id: hud
    label: 状态栏
    surface: inline # "inline" (default) | "dock" | "stage"
    dock: side # when surface: dock -> "side" (default) | "top" | "bottom"
    residency: latest # when surface: inline -> "latest" | "past" | "turn"
    when: { path: hp, op: gt, value: 0 }
    consumes: [inner, options]
    html: '<section class="tv-card" id="app"></section>'
    css: ""
    script: |
      const render = (snap: typeof tavern.current) => { /* ... */ }
      render(tavern.current)
      tavern.subscribe(render)
```

### Surface & Residency Rules

- `surface: "inline"` (default): auto-resizing frame in the reading flow.
  - `residency: "latest"` (default when `consumes` is empty): stays mounted in a stable tail slot across streaming, `record` settlement, and new turns (zero reloads, internal DOM/JS state preserved).
  - `residency: "turn"` (default when `consumes` is non-empty): mounts per turn where a consumed theater has a value (viewport-virtualized for 60fps scrolling).
  - `residency: "past"`: mounts only on historical turns. Does **not** overlap `latest`, so you can pair a `latest` HUD with a `past` compact card consuming the same theater.
- `surface: "dock"`: persistent companion panel (`side` | `top` | `bottom`) beside the reading flow.
- `surface: "stage"`: full-viewport takeover (at most one per card); receives `snapshot.history` for the active branch.

## `window.tavern` Guest SDK

The host injects the first-frame `FrontendSnapshot` synchronously before your script runs (`tavern.current` is always populated on line 1).

| API                                                      | Description                                                                                                                                                                                                            |
| :------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tavern.current` / `tavern.getSnapshot()`                | Current `FrontendSnapshot` (`state`, `derived`, `meta`, `theaters`, `value`, `turn`, `history?`, `names`, `media`, `status`, `composer`, `theme`). Includes `"x-hidden": true` state fields.                           |
| `tavern.subscribe(fn)`                                   | Subscribe to any snapshot/state/prose/status/theme change; returns unsubscribe function.                                                                                                                               |
| `tavern.on(event, fn)`                                   | Subscribe to discrete events: `"snapshot"` (`{ reason: "init" \| "update" \| "checkout", snapshot }`), `"prose:delta"`, `"status:change"`, `"state:patch"`, `"theater:update"`, `"theme:change"`, `"composer:change"`. |
| `tavern.media(catalog, item)` / `tavern.media(portrait)` | O(1) synchronous lookup returning `{ id, src?, label, aspect?, focus? }`. Emits a `contract-warn` diagnostic if unknown.                                                                                               |
| `tavern.fill(text \| { text?, note? })`                  | Populates the host composer input without sending.                                                                                                                                                                     |
| `tavern.lightbox(catalog, item)`                         | Opens the host lightbox for a media item.                                                                                                                                                                              |
| `tavern.send(text, opts?)`                               | Sends a player turn (`Promise<FrontendSnapshot>`).                                                                                                                                                                     |
| `tavern.demand(theaterId)`                               | Demands an on-demand theater on the head node (`Promise<FrontendSnapshot>`).                                                                                                                                           |
| `tavern.act(type, payload?)`                             | Calls Tier 2 QuickJS `card.logic.act(state, { type, payload }, { random })` synchronously (`<2ms`, zero LLM call) and persists the validated patch on the current branch node.                                         |

## Opt-in `.tv-*` Style Kit (`@layer tavern`)

The sandbox prepends `@layer tavern.tokens, tavern.base, tavern.kit;` with live light/dark tokens (`--surface-0..3`, `--ink`, `--ink-2..3`, `--line`, `--fill`, `--primary`, `--brand`, `--ok`, `--warn`, `--danger`, `--radius-*`, `--space-*`). Any unlayered author CSS overrides the kit without `!important`.

Classes: `.tv-card`, `.tv-glass`, `.tv-row`, `.tv-stack`, `.tv-fold`, `.tv-meter` (`style="--ratio: 0.7"` + `data-tone="ok|warn|danger|brand|info|violet"`), `.tv-steps`, `.tv-kv`, `.tv-prose`, `.tv-muted`, `.tv-mono`, `.tv-chip`, `.tv-btn`, `.tv-badge`, `.tv-tabs`.

## Authoring & Verification Loop

1. `bun run tavern card types <card.yaml> --out tavern.d.ts` — generate card-specific `State`, `Theaters`, and `CatalogMap` types for IDE completion and `tsc --noEmit`.
2. `bun run tavern card dev <card.yaml>` — live-reloading local browser preview.
3. `bun run tavern card view <card.yaml> --views [--scenario <file>]` — inspect view mount status and projected snapshots offline.
4. `bun run tavern card test <card.yaml> <scenario.yaml>` — run headless scenarios including deterministic `act: { type, payload }` steps.
