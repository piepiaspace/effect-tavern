# Card Frontend Views (`ViewSpec` / Frontend Provider)

Source of truth: `packages/runtime/src/frontend/{schema,protocol,project,document,dts}.ts`, `packages/client/src/frontend/{host,surfaces,shell-surfaces}.tsx`.

## 1. Overview

A card's `views` run inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`). Views never reach any LLM. A view is an ordinary web document in a box whose size the card declares: write standard HTML, CSS, and JS/TypeScript (transpiled with `sucrase`), or drop in a full single-file `<!doctype html>` app built with Vite/React/Vue/Pixi.

- **Zero-view cards** remain fully playable through the host reader, `<Theater>`, and Readings page.
- **A theater before a view.** Light text that folds out under a turn (an inner voice, a diary line) and a row of options are theaters the host draws natively: a theater with `surface: theater` sits in the reading flow, one with `surface: composer` offers its items above the composer. Reach for a view when the card needs drawing of its own: a meter, a portrait, a player, a map, a panel, a game. A view folds its own content freely (§4); it never pushes the reading flow.

## 2. Schema (`ViewSpec`)

```yaml
views:
  - id: hud
    label: 状态栏
    surface: inline # "inline" (default) | "dock" | "stage"
    dock: side # when surface: dock -> "side" (default) | "top" | "bottom"
    frame: { height: 220 } # the box: see §3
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

## 3. Surfaces & Frames

Every view's box is declared on `frame`; the host never asks the document for a size. The `<iframe>` always fills its box (100% × 100%).

| Surface                        | `frame` fields                   | Box                                                                                         | Undeclared    |
| :----------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------ | :------------ |
| `inline`                       | `height` or `aspect`, never both | as wide as the reading column; `aspect` (width over height) sets the height from that width | `height: 240` |
| `dock`, `dock: side`           | `width`, `weight`                | a column as tall as the reader                                                              | `width: 340`  |
| `dock`, `dock: top` / `bottom` | `height`, `weight`               | a band as wide as the reader                                                                | `height: 180` |
| `stage`                        | none                             | the whole reader                                                                            | —             |

`width`, `height` and `weight` are CSS pixels (weight: a share), finite and above 0. `aspect` is a positive number or a `"W/H"` string (`16/9`), the notation catalog items use. A field the surface does not read is a `card check` error, `weight` off a dock included.

- **`surface: "inline"`** (default): a box in the reading flow, always open. The host never grows or shrinks it; a turn's box has its size before the view loads, so the reader never jumps. Content taller than the box scrolls inside the view's own document.
  - `residency: "latest"` (default when `consumes` is empty): stays mounted in a stable tail slot across streaming, `record` settlement, and new turns (zero reloads, internal DOM/JS state preserved).
  - `residency: "turn"` (default when `consumes` is non-empty): mounts per turn where a consumed theater has a value (viewport-virtualized via a shared `IntersectionObserver`). Set `mountOnEmpty: true` when the view should mount on turns where its consumed theater has no value yet, such as a control surface that uses `previewAct` to offer an action before the first result.
  - `residency: "past"`: mounts only on historical turns. Does **not** overlap `latest`, so a `latest` view and a `past` view may consume the same theater.
- **`surface: "dock"`**: a companion panel beside the reading flow; it always reads the newest turn.
  - `side`: a column on a wide screen, at most 42% of the panel. Below the client's wide breakpoint (`72rem`) the host turns it into a drawer over the reader, its declared width up to the panel's width less 32px: closed at first, opened and closed from one button in the top strip, a press on the scrim, or Escape while the focus is outside the view's own document (inside the frame, the key belongs to the view). The frame stays mounted while the drawer is closed and is never reloaded by opening, closing, or a resize across the breakpoint: script state and playing audio survive.
  - `top` / `bottom`: a band at every width, at most `35dvh` tall.
  - Several docks in one slot: the slot takes the largest declared extent among them and they share it by `weight` (default 1), stacked in the side column, side by side in a band. Each scrolls its own document.
- **`surface: "stage"`**: full-viewport takeover (at most one per card); receives `snapshot.history` for the active branch.
- **`replaces: "stream"`**: one persistent inline view replaces the complete reading column. Declare `history: "all"` to receive the branch, then render `snapshot.turn` and `snapshot.draft` in one document. The host keeps its shell, Composer, and docks. It remains mounted across turns and branch changes.
- **`chrome: "minimal"`** on a stage view hides the surrounding shell controls while the stage owns the reader. A floating capsule retains run status, Inspector access, and a return to the native reader.

```yaml
views:
  - id: book
    replaces: stream
    history: all
    html: |
      <main id="book"></main>
      <script>
        const draw = (s) => {
          const turns = s.history ?? (s.turn ? [s.turn] : [])
          document.querySelector("#book").replaceChildren(...turns.map((t) => {
            const article = document.createElement("article")
            article.textContent = t.prose
            return article
          }))
          if (s.draft) {
            const draft = document.createElement("article")
            draft.textContent = s.draft.text
            document.querySelector("#book").append(draft)
          }
        }
        tavern.subscribe(draw)
        draw(tavern.current)
      </script>
```

A view needs no host control to open or close it: an inline view is always open, and a panel the player opens and closes is a side dock.

For complete cards, see [the L3 stream-reader example](../examples/stream-reader.yaml) and [the L4 empty-story preview example](../examples/stage-preview.yaml), with its [offline scenario](../examples/stage-preview.scenario.yaml). The first renders `history: all` and the in-flight draft in one view; the second previews an action before its first story node exists.

## 4. The Document

The host adds two things to a view's document and nothing else: the CSP `<meta>` and the `window.tavern` bridge script. No reset, no margins, no fonts, no colors, no CSS variables, no classes, no attributes on `<html>`.

- **Shorthand** (`html` without `<!doctype html>`, plus optional `css` and `script`): assembled into an empty HTML5 document — its `<head>` holds the CSP, the bridge, `<meta charset="utf-8">`, `<meta name="viewport" content="width=device-width, initial-scale=1">` and your `<style>`; its `<body>` your markup, then your `<script>`. The browser's own defaults apply, `body { margin: 8px }` among them.
- **Full document** (`<!doctype html>` or `<html>`): hosted as written, the CSP and the bridge put first in its `<head>` (so `window.tavern` exists before any script of yours runs); `css` and `script`, when given too, close its `<head>` and `<body>`. Bring your own charset and viewport `<meta>`.

The box is the document's viewport: `100%` of `html`, `100vh` / `100dvh` and media queries all measure it. Lay it out like any page:

```css
/* fill the box */
html,
body {
  height: 100%;
  margin: 0;
}
```

Content taller than the box scrolls the document, as any page does.

**Folds are the document's own.** A `<details>` (or any fold the view writes) opens inside the box: the page reflows and scrolls, the box keeps its declared size. A side dock, a tall column that scrolls its own page, is the natural home for collapsible sections. Prefer native `<details>` with a styled `<summary>` (keyboard and screen readers come free), and update nodes in place on a new snapshot rather than rebuilding them, so a section stays as the player left it; `::details-content` with `interpolate-size: allow-keywords` animates the open in plain CSS where the browser has them. When a fold can take the page past its box, keep the scrollbar from shoving the column narrower as it appears: hide it (`scrollbar-width: none`, the page still scrolls) and hint at what lies below with the view's own means, such as a foot fade on a `scroll()` timeline, or reserve its lane with `scrollbar-gutter: stable`. What a view cannot do is change its box: a fold that should push the reading flow open under a turn is a theater.

A card brings all of its own CSS. Nothing the host page uses is visible inside the frame.

## 5. Light & Dark

The host's scheme is data: `tavern.current.theme.scheme` (`"light" | "dark"`), the `theme:change` event, and `subscribe` (called on a theme change too). The host never touches the document. A view either follows the host or keeps a look of its own world; either way it states the scheme:

```ts
const render = (snap: typeof tavern.current) => {
  document.documentElement.style.colorScheme = snap.theme.scheme
  // ...
}
render(tavern.current)
tavern.subscribe(render)
```

```css
:root {
  --paper: light-dark(#f8f3ea, #25211c);
  --ink: light-dark(#2f2a24, #ede5d8);
  color: var(--ink);
}
```

- **Why the line matters.** The frame is transparent while the document's `color-scheme` matches the page around it. When they differ, the browser paints the whole box with an opaque canvas of the document's scheme: a white box in a dark reader, a black one in a light reader (Chrome and WebKit). A document with no `color-scheme` is light.
- **`color-scheme: light dark` in CSS alone is not enough.** WebKit (Safari, and the app's WebView on Apple platforms) resolves it from the system setting, not from the host's theme, so a reader set to dark on a light system still gets a light canvas.
- **A fixed look** (a walnut radio, a parchment that never darkens) sets the line too and simply doesn't use `light-dark()`. Painting the whole canvas (`html { background: … }`) also hides the mismatch, at the cost of square corners.

## 6. `window.tavern` Guest SDK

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
| `tavern.previewAct(type, payload?, options?)`            | Runs `card.logic.act` against a copy of the current state and returns its preview without writing state or theater output.                                                                                                                               |
| `tavern.retry(nodeId?)`                                  | Narrates again in place a node (`nodeId`, or the head) whose prose failed or was stopped before any came, on the action, plan and lookup it kept: nothing is rolled or looked up again; refused once a turn follows it (`Promise<FrontendSnapshot>`).    |

`ready` is the bridge's own handshake; a view never reports its size.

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

## 7. Exemplars

- [`examples/starter.yaml`](../examples/starter.yaml) — an inline strip (`frame: { height: 112 }`) following the host's light and dark.
- [`examples/status-view.yaml`](../examples/status-view.yaml) — a side dock that consumes `options` and falls back to chores of its own, with tabs and `tavern.fill`; a per-turn inline radio with a fixed look whose long broadcasts scroll inside it.
- [`samples/ferry/ferry.yaml`](../../../samples/ferry/ferry.yaml) — an inline signboard with a portrait (`tavern.lightbox`), a bundled score, and a river that rises with the tide. Its `inner` theater has no view: switched on, it reads as a theater.
- [`packages/runtime/test/cards/ri.yaml`](../../../packages/runtime/test/cards/ri.yaml) — a side-dock handbook consuming `inner` and `options` on the newest turn: the whisper a sealed `<details>` that each new turn reseals, the replies a fold the player keeps open or shut. Earlier turns show `inner` as the host's own theater.

## 8. Porting a SillyTavern Status Bar

A SillyTavern status bar is three things in one regex: numbers the model rewrites each turn, a block of side text, and the HTML that draws them. Take them apart:

1. The numbers become `state` fields with `x-prompt` rules (`x-bands` for named ranges); `record` updates them after the prose.
2. Side text (an inner voice, a diary entry, a summary line) becomes a theater; the host draws it under the turn. Suggested replies become a `surface: composer` theater.
3. Only the drawing becomes a view, reading `state`, `meta` and `derived` from `tavern.current`. Choose its surface by what it is: a strip that belongs to the newest turn is an `inline` view with a declared `height`; a panel the player keeps at hand is a side dock. A fold the old bar opened inside the message is a theater when it should push the reading flow, or a `<details>` in the dock's own document; an inline box never grows to fit it.

## 9. Authoring & Verification Loop

1. `bun run tavern card types <card.yaml> --out tavern.d.ts` — generate card-specific `State`, `Theaters`, and `CatalogMap` types for IDE completion and `tsc --noEmit`.
2. `bun run tavern card view <card.yaml> --views [--scenario <file>] [--json]` — inspect each view offline (no HTML execution, no LLM calls): where it mounts and the box it gets there, resolved from `frame` and the defaults (`hud (状态栏) [inline/latest, height 112px]: mounted`, `hud (小屋状态) [side dock, width 300px, weight 1]: mounted consumes=[options]`), and whether it mounts at that state and why not; pass `--json` for the resolved `frame` and the full projected snapshots. The client's clamps (the 42% column, the `35dvh` band, the narrow drawer) apply on top.
3. `bun run tavern card test <card.yaml> <scenario.yaml>` — run headless scenarios including deterministic `act: { type, payload }` steps.
4. Look at each view in a browser at its declared box, at a phone width and a desktop width, in the host's light and dark.
