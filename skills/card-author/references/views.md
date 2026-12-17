# Card Frontend Views (`ViewSpec` / Frontend Provider)

Source of truth: `packages/runtime/src/frontend/{schema,protocol,project,kit,document,dts}.ts`, `packages/client/src/frontend/{host,surfaces,shell-surfaces}.tsx`.

## Overview

A card's `views` run inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`). Views never reach any LLM. Because isolation is physical, authors write standard HTML, CSS, and JS/TypeScript (transpiled with `sucrase`), or drop in a full single-file `<!doctype html>` app built with Vite/React/Vue/Pixi.

- **Zero-view cards** remain fully playable through the host reader, `<Theater>`, and Readings page.

## Schema (`ViewSpec`)

```yaml
views:
  - id: hud
    label: 状态栏
    surface: inline # "inline" (default) | "dock" | "stage"
    dock: side # when surface: dock -> "side" (default) | "top" | "bottom"
    weight: 1 # when surface: dock -> share of its slot beside the slot's other docks (positive, default 1)
    residency: latest # when surface: inline -> "latest" | "past" | "turn"
    when: { path: hp, op: gt, value: 0 }
    consumes: [inner, options]
    html: '<section id="app"></section>'
    css: ""
    script: |
      const render = (snap: typeof tavern.current) => { /* ... */ }
      render(tavern.current)
      tavern.subscribe(render)
```

### Surface & Residency Rules

- `surface: "inline"` (default): auto-resizing frame in the reading flow.
  - `residency: "latest"` (default when `consumes` is empty): stays mounted in a stable tail slot across streaming, `record` settlement, and new turns (zero reloads, internal DOM/JS state preserved).
  - `residency: "turn"` (default when `consumes` is non-empty): mounts per turn where a consumed theater has a value (viewport-virtualized via a shared `IntersectionObserver`).
  - `residency: "past"`: mounts only on historical turns. Does **not** overlap `latest`, so you can pair a `latest` HUD with a `past` compact card consuming the same theater.
- `surface: "dock"`: persistent companion panel (`side` | `top` | `bottom`) beside the reading flow. Several docks in one slot share it by `weight` (flex grow, default 1): stacked in the side column (side by side on a narrow screen), side by side in a top or bottom band. Each frame scrolls its own document. `weight` on any other surface is ignored and `card check` warns.
- `surface: "stage"`: full-viewport takeover (at most one per card); receives `snapshot.history` for the active branch.

### Inline Frame Sizing

An inline frame is exactly as tall as its content, both ways: a `<details>` opened from 200px to 600px and closed again returns to 200px. The root never scrolls (`html` gets `overflow: hidden`).

- **Fragment** (`html` without `<!doctype html>`): your markup sits in `<div id="__tavern_inline_root__" style="display:flow-root">`, and that box's height is the frame's (child margins included). `html` and `body` are the host's wrapper: their margin, padding, overflow and height are fixed, so style your own elements instead.
- **Full document**: `html` is held at `height: auto` with no root scroll and `body` at `height: auto; min-height: 0`; the body keeps its own `display` (flex, grid), margins and layout, and the frame is as tall as `html`.
- `vh` / `vmin` / `vmax` / `vb` inside an inline frame measure the frame itself and hold it at whatever height it reached: size with content, `px` or `rem`. The view reports a one-time `contract-warn` (`inline-viewport-unit`) when its styles use them.
- A press (pointer or key) in the view that resizes it within 400ms keeps the pressed point where it was on screen in the reader; a narrower or wider slot remeasures the frame, and past turns' frames remember their height per width.
- Every sandbox document has `<meta name="viewport" content="width=device-width, initial-scale=1">` (a full document's own wins), and a fragment's `button`, `a`, `summary` and `[role="button"]` get `touch-action: manipulation`.

## `window.tavern` Guest SDK

The host injects the first-frame `FrontendSnapshot` synchronously before your script runs (`tavern.current` is always populated on line 1).

| API                                                      | Description                                                                                                                                                                                                                                              |
| :------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tavern.current` / `tavern.getSnapshot()`                | Current `FrontendSnapshot` (`state`, `derived`, `meta`, `theaters`, `value`, `turn`, `history?`, `names`, `media`, `status`, `composer`, `theme`). Includes `"x-hidden": true` state fields.                                                             |
| `tavern.subscribe(fn)`                                   | Subscribe to any snapshot/state/prose/status/theme change; returns unsubscribe function.                                                                                                                                                                 |
| `tavern.on(event, fn)`                                   | Subscribe to discrete events: `"snapshot"` (`{ reason: "init" \| "update" \| "checkout", snapshot }`), `"prose:delta"`, `"status:change"`, `"state:patch"`, `"theater:update"`, `"theme:change"`, `"composer:change"`.                                   |
| `tavern.media(catalog, item)` / `tavern.media(portrait)` | O(1) synchronous lookup returning `{ id, src?, label, aspect?, focus? }`. Emits a `contract-warn` diagnostic if unknown.                                                                                                                                 |
| `tavern.fill(text \| { text?, note? })`                  | Populates the host composer input without sending.                                                                                                                                                                                                       |
| `tavern.lightbox(catalog, item)`                         | Opens the host lightbox for a media item.                                                                                                                                                                                                                |
| `tavern.send(text, opts?)`                               | Sends a player turn (`Promise<FrontendSnapshot>`).                                                                                                                                                                                                       |
| `tavern.demand(theaterId)`                               | Demands an on-demand theater on the head node (`Promise<FrontendSnapshot>`).                                                                                                                                                                             |
| `tavern.stop()`                                          | The player's Stop for the run named by `tavern.current.status.runId` (the tavern's own id for that run): sent at once beside the RPC queue (it never waits behind a pending `send`), and nothing when idle or once that run has ended.                   |
| `tavern.skipStage(stage, nodeId?)`                       | Declines one later stage (`"polish"`, `"record"`, `"theater"`, `"passage"`) of the run named by `status.runId`, on `nodeId` or the node the run is on: that stage alone is cut and written skipped, the run goes on. Same channel and rules as `stop()`. |
| `tavern.act(type, payload?)`                             | Asynchronously invokes Tier 2 QuickJS `card.logic.act(state, { type, payload }, { random })` (zero LLM call) and persists the validated `{ state, events? }` patch on the active branch head (`Promise<FrontendSnapshot>`).                              |

### Loading Bundled Audio, Video & Custom Fonts

`tavern.media(catalog, item)?.src` resolves bundled files (and `https://` catalogs) to sandbox-ready URLs with `Accept-Ranges: bytes` and `Access-Control-Allow-Origin: *`:

```ts
// Audio / video (<audio> / <video>)
const sfx = tavern.media("sfx", "chime")?.src
if (sfx) {
  const audio = new Audio(sfx)
  audio.play().catch(() => {})
}
const clip = tavern.media("clips", "intro")?.src
if (clip) (document.getElementById("intro") as HTMLVideoElement).src = clip

// Custom font via FontFace (connect-src 'none' still permits font-src)
const font = tavern.media("fonts", "serif")?.src
if (font) {
  const face = new FontFace("CardSerif", `url("${font}")`)
  face
    .load()
    .then((loaded) => document.fonts.add(loaded))
    .catch(() => {})
}
```

## Theme Tokens & Author-Owned Styles

Authors own the DOM and CSS inside their view. Full `<!doctype html>` documents are never given a CSS reset and their `data-theme` / `color-scheme` attributes are never overwritten.

The sandbox exposes live light/dark host CSS variables in `@layer tavern.tokens` (`--surface-0..3`, `--ink`, `--ink-2..3`, `--line`, `--fill`, `--primary`, `--brand`, `--ok`, `--warn`, `--danger`, `--radius-*`, `--space-*`) as an opt-in convenience; authors are free to ignore them completely.

## Authoring & Verification Loop

1. `bun run tavern card types <card.yaml> --out tavern.d.ts` — generate card-specific `State`, `Theaters`, and `CatalogMap` types for IDE completion and `tsc --noEmit`.
2. `bun run tavern card view <card.yaml> --views [--scenario <file>] [--json]` — inspect view mount status offline (no HTML execution, no LLM calls); pass `--json` for full projected snapshots.
3. `bun run tavern card test <card.yaml> <scenario.yaml>` — run headless scenarios including deterministic `act: { type, payload }` steps.
