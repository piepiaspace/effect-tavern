# Card Frontend Views (`ViewSpec` / Frontend Provider)

Source of truth: `packages/runtime/src/frontend/{schema,placement,protocol,history,project,document,dts}.ts`, `packages/client/src/frontend/{host.ts,snapshot.ts,surfaces.tsx,shell-surfaces.tsx}`.

## 1. Overview

A card's `views` run inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`). Views never reach any LLM. A view is an ordinary web document: write standard HTML, CSS, and JS/TypeScript (transpiled with `sucrase`), or drop in a full single-file `<!doctype html>` app built with Vite/React/Vue/Pixi. It reads the story through `window.tavern` and acts on it with the story's own commands, the same ones the HTTP API and the CLI take.

- **Zero-view cards** remain fully playable through the host reader, `<Theater>`, and Readings page.
- **A theater before a view.** Light text that folds out under a turn (an inner voice, a diary line) and a row of options are theaters the host draws natively: a theater with `surface: theater` sits in the reading flow, one with `surface: composer` offers its items above the composer. Reach for a view when the card needs drawing of its own: a meter, a portrait, a player, a map, a panel, a reading flow of its own, a game.

Four surfaces, by how much of the reader a view takes:

| Level | Surface  | What it is                                                                   | Exemplar                                               |
| :---- | :------- | :--------------------------------------------------------------------------- | :----------------------------------------------------- |
| L1    | `inline` | a box in the reading flow, on the newest turn or on each turn                | [starter.yaml](../examples/starter.yaml)               |
| L2    | `dock`   | a panel beside the reading flow                                              | [status-view.yaml](../examples/status-view.yaml)       |
| L3    | `stream` | the reading flow itself, inside the host's top bar, composer and docks       | [stream-letters.yaml](../examples/stream-letters.yaml) |
| L4    | `stage`  | the whole reader: the card's own screen, from the empty story on if it likes | [stage-caravan.yaml](../examples/stage-caravan.yaml)   |

## 2. Schema (`ViewSpec`)

```yaml
views:
  - id: hud
    label: 状态栏
    surface: inline # "inline" (default) | "dock" | "stream" | "stage"
    dock: side # a dock's slot: "side" (default) | "top" | "bottom"
    frame: { height: 220 } # an inline view's or a dock's box (§3)
    residency: latest # an inline view's: "latest" | "past" | "turn"
    chrome: minimal # a stage's: "default" | "minimal"
    mountOnEmpty: true # a dock's, a stream's or a stage's (§4)
    history: 20 # how much of the line it reads: a count of turns, or "all" (§7)
    when: { path: hp, op: gt, value: 0 }
    consumes: [inner, options]
    html: '<section id="app"></section>'
    css: ""
    script: |
      const render = (snap: typeof tavern.current) => { /* ... */ }
      render(tavern.current)
      tavern.subscribe(render)
```

Each field belongs to the surfaces that read it. One declared on a surface that does not (`dock` off a dock, `chrome` off a stage, `mountOnEmpty` on an inline view, a `frame` field the surface has no use for) is a `card check` error at its own path (`views.<id>.chrome`); `residency` other than `latest` off an inline view is a warning. A card declares at most one `stream` and at most one `stage`.

## 3. Surfaces & Frames

Every inline view's and dock's box is declared on `frame`; the host never asks the document for a size. The `<iframe>` always fills its box (100% × 100%).

| Surface                        | `frame` fields                   | Box                                                                                         | Undeclared    |
| :----------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------ | :------------ |
| `inline`                       | `height` or `aspect`, never both | as wide as the reading column; `aspect` (width over height) sets the height from that width | `height: 240` |
| `dock`, `dock: side`           | `width`, `weight`                | a column as tall as the reader                                                              | `width: 340`  |
| `dock`, `dock: top` / `bottom` | `height`, `weight`               | a band as wide as the reader                                                                | `height: 180` |
| `stream`                       | none                             | the reading flow's place, between the host's top bar and its composer                       | —             |
| `stage`                        | none                             | the whole reader                                                                            | —             |

`width`, `height` and `weight` are CSS pixels (weight: a share), finite and above 0. `aspect` is a positive number or a `"W/H"` string (`16/9`), the notation catalog items use.

- **`surface: "inline"`** (default): a box in the reading flow, always open. The host never grows or shrinks it; a turn's box has its size before the view loads, so the reader never jumps. Content taller than the box scrolls inside the view's own document.
  - `residency: "latest"` (default when `consumes` is empty): stays mounted in a stable tail slot across streaming, `record` settlement, and new turns (zero reloads, internal DOM/JS state preserved).
  - `residency: "turn"` (default when `consumes` is non-empty): mounts on each turn where a consumed theater has a value (viewport-virtualized via a shared `IntersectionObserver`).
  - `residency: "past"`: mounts only on earlier turns. Does **not** overlap `latest`, so a `latest` view and a `past` view may consume the same theater.
  - `turn` and `past` views are read-only (`snapshot.view.interactive` is false): they show a turn that is not the head.
- **`surface: "dock"`**: a companion panel beside the reading flow; it always reads the newest turn.
  - `side`: a column on a wide screen, at most 42% of the panel. Below the client's wide breakpoint (`72rem`) the host turns it into a drawer over the reader, its declared width up to the panel's width less 32px: closed at first, opened and closed from one button in the top strip, a press on the scrim, or Escape while the focus is outside the view's own document (inside the frame, the key belongs to the view). The frame stays mounted while the drawer is closed and is never reloaded by opening, closing, or a resize across the breakpoint: script state and playing audio survive.
  - `top` / `bottom`: a band at every width, at most `35dvh` tall.
  - Several docks in one slot: the slot takes the largest declared extent among them and they share it by `weight` (default 1), stacked in the side column, side by side in a band. Each scrolls its own document.
- **`surface: "stream"`**: one document in the place of the reading flow. It is mounted once and kept across turns and checkouts; the host keeps its top bar, composer and docks around it, and draws nothing of the flow itself. Everything that was the flow is the stream's to draw: the turns' prose and the player's lines, each turn's theaters (`turn.theaters`; declare `consumes` for the ones it draws), the run in flight, the actions on a turn (swipe, retry, versions). It has no frame and no residency, and a card has at most one. It declares `history` to read the line (§7) and keeps one DOM node per turn, touched only when a `history:delta` names it.
- **`surface: "stage"`**: the whole reader (at most one per card): the card's own screen, a game, a title page. It reads the head like a dock and declares `history` to read the line.
  - `chrome: "minimal"` (a stage's alone): the host's top bar and side rail give way to one small floating capsule holding the run in flight and its stop, the inspector, and the way back to the native reader. `"default"` keeps the host's top bar and side rail around the stage.

A view needs no host control to open or close it: an inline view is always open, a panel the player opens and closes is a side dock, and a stream or a stage is the reader.

## 4. The Empty Story (`mountOnEmpty`)

A story with no turn yet is empty: `snapshot.turn` is `null`, `snapshot.state` is the card's starting state (`state.initial`) and `snapshot.derived` what `logic.derive` makes of it, `history` is `[]`. A view on the empty story draws from them as from any turn's. An inline view never mounts there (it lives in a turn, and there is none). A dock, a stream or a stage mounts there when its `mountOnEmpty` is `true`; unsaid, it does not. Its `when` is judged on the starting state like any turn's.

`mountOnEmpty` is about the empty story alone; on later turns a view mounts by its surface, `when` and residency as above. A view mounted on the empty story opens the story itself:

- `tavern.greet({ greeting })` opens one of the card's greetings (a stream's cover page, as in [stream-letters.yaml](../examples/stream-letters.yaml)).
- `tavern.advance({ action })` lands the first turn moved by the card's own `act` (a stage's character creation, as in [stage-caravan.yaml](../examples/stage-caravan.yaml)); `tavern.previewAct` shows beforehand what it will land (§8).

Leave it unsaid, and the host shows its own opening on an empty story and the view mounts with the first turn. A stage on a card with no greetings says `mountOnEmpty: true` to be its own opening.

## 5. The Document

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

## 6. Light & Dark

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

## 7. Reading the Story

The host puts the first `FrontendSnapshot` into the document before any script of yours runs: `tavern.current` is populated on line 1. Run `bun run tavern card types <card>` for its exact types, with the card's `State`, `Theaters` and catalogs.

| Field                                 | What it holds                                                                                                                                                                                                                                                                                                                            |
| :------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `view`                                | `{ id, surface, latest, interactive }`                                                                                                                                                                                                                                                                                                   |
| `revision`                            | the story's revision this was painted from; every write names it (§8)                                                                                                                                                                                                                                                                    |
| `status`                              | `{ phase, busy, streaming, runId, plan? }`: the run in flight (`runId` null when idle) and the plan the story runs                                                                                                                                                                                                                       |
| `state`, `derived`, `meta`            | `turn`'s state (`x-hidden` fields included), what `logic.derive` returns, each field's metadata; on an empty story the starting state and its derived                                                                                                                                                                                    |
| `value`                               | the one theater the view consumes, on `turn`, when it consumes exactly one                                                                                                                                                                                                                                                               |
| `turn`                                | the committed turn the view stands on: the line's head (null on an empty story), or an inline view's own turn. Its `siblings` are its versions: the committed turns under its parent, oldest first, itself among them (a swipe, a reword or an edit adds one); `tavern.checkout(id)` of one moves the line to that version's newest leaf |
| `draft`                               | the run in flight writing a turn; null when none, and always for a view of an earlier turn                                                                                                                                                                                                                                               |
| `history`                             | the line up to `turn`, oldest first, for a view that declares `history`                                                                                                                                                                                                                                                                  |
| `names`, `media`, `composer`, `theme` | the card's names, resolved media, the host composer's text and note, `{ scheme }`                                                                                                                                                                                                                                                        |

**`turn` ⊥ `draft`.** A turn is committed: `{ id, parentId, number, siblings, heading?, input, prose, proseStatus, theaters, told, events, sources, illustrations, over? }`, `number` its floor (its place on the line from the root, the first turn 1). `illustrations` are the pictures its theaters placed in its prose, in order, each `{ catalog, id, label, src?, aspect?, focus?, afterParagraph }` resolved for the page: a stream drawing the passage puts each after paragraph `afterParagraph` (1 the first; paragraphs are what blank lines part), as the reader does. The run in flight is never a turn: `draft` is `{ runId, parentId, targetNumber, phase, input, text, nodeId, events, told }`. Its node, written pending before any model is asked with the action's verdict in it, is the draft's (`nodeId`, `events`, `told`) until its prose settles, and the line ends at its parent meanwhile. Draw the draft at its real floor: a swipe, a reword or an edit of an earlier turn has that turn's parent and number, so the turns at `targetNumber` and after are the ones being written again. Its prose grows by `draft:delta`. Once the prose settles the turn lands on the line (a `history:delta` adds a turn whose id is `draft.nodeId`), and the run may go on with its record and theaters while `status.busy` holds; `draft` turns null when the run ends.

**Events.** `tavern.subscribe(fn)` calls `fn(snapshot)` after every change of any kind. `tavern.on(event, fn)` hears one kind, before the subscribers:

| Event             | Payload                                                                                                                      |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`        | `{ reason, snapshot }`: `"init"`, `"update"`, `"checkout"` (the head moved to another line), `"resync"` (the history afresh) |
| `history:delta`   | `{ from, to, dropped, amended, added }`: what changed on the view's history; heard before the `update` snapshot it came with |
| `draft`           | the run in flight opened, moved on, wrote its node, or ended (null)                                                          |
| `draft:delta`     | `{ runId, delta, text }`: the prose so far                                                                                   |
| `status:change`   | the new `status`                                                                                                             |
| `state:patch`     | `{ patches, before, after, derived, meta, events }`: an act or edit in place on the head                                     |
| `theater:update`  | `{ theaterId, value }`                                                                                                       |
| `theme:change`    | `{ scheme }`                                                                                                                 |
| `composer:change` | `{ text, note }`                                                                                                             |

**History.** `history: n` reads the last `n` turns in the first snapshot, `"all"` the whole line. After that the bridge keeps `tavern.current.history` by deltas: the entries still on the line stand (`amended` replacing any whose content moved), the rest of what it held is `dropped`, `added` follows the last one standing. A `checkout` or a `resync` snapshot carries the window afresh; a delta that does not follow from what the bridge holds makes it ask for one itself. `tavern.earlier(count)` fetches the `count` turns before the oldest one held, puts them at the front of `current.history` and resolves with them. `tavern.foldHistory(list, delta)` folds a delta into a list of your own.

A view that keeps one DOM node per turn (a stream) draws its window on `init`, `checkout` and `resync`, and on `history:delta` removes the rows `dropped` names, redraws the ones `amended` names and appends `added`: never the whole page per snapshot.

```ts
const rows = new Map<number, HTMLElement>()
tavern.on("history:delta", ({ dropped, amended, added }) => {
  for (const id of dropped) (rows.get(id)?.remove(), rows.delete(id))
  for (const turn of amended) rows.get(turn.id)?.replaceWith(row(turn))
  for (const turn of added) list.append(row(turn))
})
tavern.on("snapshot", ({ reason, snapshot }) => {
  if (reason !== "update") list.replaceChildren(...(snapshot.history ?? []).map(row))
})
```

(`row(turn)` builds a turn's node and records it in `rows`.)

## 8. Acting on the Story

Every write is one of the story's commands, the same algebra the HTTP API (`POST /`) and the CLI (`tavern story do`) take. It resolves with the snapshot after it and rejects with an `Error` carrying `code`. Each names the revision the view painted from (`current.revision`) by itself: a story that has moved past it refuses the write with `code: "stale-revision"` (and `revision`, where the story is now), and the host pushes the latest snapshot. Redraw and let the player decide again; never resend a refused write blindly. Other codes: `"busy"` (a run is in flight), `"rejected"` (the command does not hold, such as an act the card's logic refused, with its message). Only a view at the head writes (`view.interactive`).

| Write                                                                   | What it does                                                                                                                                                                                                     |
| :---------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `advance({ parent?, input?, action?, facts?, prose?, stages? })`        | a new turn under `parent` (the head when unsaid, a root when null), on an empty story the first: the player's line, a move through the card's `act`, facts and prose set down as what happened, stages asked for |
| `act(type, payload?)`                                                   | a move through the card's `act` on the head, in place: a fact of that turn from then on                                                                                                                          |
| `setField(patches, nodeId?)`                                            | the player's own edit of state fields on a turn (the head when unsaid)                                                                                                                                           |
| `greet({ greeting?, patches?, note? })`                                 | the story's opening: one of the card's greetings, or a new one written over its note                                                                                                                             |
| `swipe(nodeId?)`                                                        | the whole turn again under the same parent, its action rolled again                                                                                                                                              |
| `reword({ nodeId?, note? })`                                            | the prose again over what the turn established, with a word to the narrator                                                                                                                                      |
| `edit({ nodeId?, text?, input? })`                                      | the player's own prose, or their line revised with the prose kept: a sibling settled over it                                                                                                                     |
| `checkout(nodeId \| null)`                                              | the head to a version's newest leaf, or to an empty line                                                                                                                                                         |
| `retry(nodeId?)`                                                        | narrates again in place a turn whose prose failed or was stopped before any came, on the action and plan it keeps; refused once a turn follows it                                                                |
| `demand(theaterId, nodeId?)`                                            | runs a theater on a turn (the head when unsaid)                                                                                                                                                                  |
| `setNote({ key, summary, body }, nodeId?)` / `forgetNote(key, nodeId?)` | a note of the branch's memory written or forgotten                                                                                                                                                               |
| `perform(command)`                                                      | any command of the algebra as it is (`{ kind, node?, … }`)                                                                                                                                                       |

Reads and the host's own hands:

| Call                                            | What it does                                                                                                                                                             |
| :---------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previewAct(type, payload?, { state?, seed? })` | the card's `act` run on `state` (`current.state` when unsaid), nothing written; resolves `{ state, derived, patches, events, narrative?, seed }` (below)                 |
| `earlier(count)`                                | the `count` turns before the oldest one held (§7)                                                                                                                        |
| `foldHistory(list, delta)`                      | a delta folded into a list of turns (§7)                                                                                                                                 |
| `media(catalog, item)` / `media(portrait)`      | a synchronous lookup returning `{ id, src?, label, aspect?, focus? }`; an unknown one sends a `contract-warn` diagnostic                                                 |
| `fill(text \| { text?, note? })`                | fills the host composer without sending                                                                                                                                  |
| `lightbox(catalog, item)`                       | opens the host lightbox on a media item                                                                                                                                  |
| `stop()`                                        | the player's Stop for the run named by `current.status.runId`: sent at once beside any write still waiting, nothing when idle or once that run has ended                 |
| `skipStage(stage, nodeId?)`                     | declines one later stage (`"polish"`, `"record"`, `"theater"`, `"passage"`) of that run, on `nodeId` or the node the run is on: that stage alone is cut, the run goes on |

**`previewAct`.** The act runs as `card.logic.act(state, { type, payload }, { random })` would, on a copy: no state, theater or seed is written. `seed` unsaid is the one the act would draw if done now: the head's next act, or on an empty story the first turn's action. So on an empty story `previewAct("create", shape)` shows exactly the state, derived values and narrative that `advance({ action: { type: "create", payload: shape } })` will land, dice included; a view can call it on every change of a form, dropping answers older than the newest asked. On a later turn the default seed is an in-place `act`'s, not a new turn's: preview a move that rolls dice for a new turn only when showing its roll is the card's intent.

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

## 9. Exemplars

- [`examples/starter.yaml`](../examples/starter.yaml) — an inline strip (`frame: { height: 112 }`) following the host's light and dark.
- [`examples/status-view.yaml`](../examples/status-view.yaml) — a side dock that consumes `options` and falls back to chores of its own, with tabs and `tavern.fill`; a per-turn inline radio with a fixed look whose long broadcasts scroll inside it.
- [`examples/stream-letters.yaml`](../examples/stream-letters.yaml) — a stream: the reading flow as a stack of letters, one row per turn kept by `history:delta`, the draft at its floor (a swipe dims the letter it writes again), a `history: 30` window reaching back with `earlier` as the reader scrolls up, the tail followed while a letter is written, swipe, retry and stop, and a cover on the empty story that opens the greeting.
- [`examples/stage-caravan.yaml`](../examples/stage-caravan.yaml) — a stage with `chrome: minimal` and `mountOnEmpty: true` on a card with no greetings: the empty story is its character creation (`previewAct` on every change, `advance({ action })` to set out), then the road on the same stage: state, moves as narrated turns, a journey log over `history: 12`, stop, retry, reword, and `checkout(null)` for a new traveler at the end.
- [`samples/ferry/ferry.yaml`](../../../samples/ferry/ferry.yaml) — an inline signboard with a portrait (`tavern.lightbox`), a bundled score, and a river that rises with the tide. Its `inner` theater has no view: switched on, it reads as a theater.
- [`packages/runtime/test/cards/ri.yaml`](../../../packages/runtime/test/cards/ri.yaml) — a side-dock handbook consuming `inner` and `options` on the newest turn: the whisper a sealed `<details>` that each new turn reseals, the replies a fold the player keeps open or shut. Earlier turns show `inner` as the host's own theater.

## 10. Porting a SillyTavern Status Bar

A SillyTavern status bar is three things in one regex: numbers the model rewrites each turn, a block of side text, and the HTML that draws them. Take them apart:

1. The numbers become `state` fields with `x-prompt` rules (`x-bands` for named ranges); `record` updates them after the prose.
2. Side text (an inner voice, a diary entry, a summary line) becomes a theater; the host draws it under the turn. Suggested replies become a `surface: composer` theater.
3. Only the drawing becomes a view, reading `state`, `meta` and `derived` from `tavern.current`. Choose its surface by what it is: a strip that belongs to the newest turn is an `inline` view with a declared `height`; a panel the player keeps at hand is a side dock. A fold the old bar opened inside the message is a theater when it should push the reading flow, or a `<details>` in the dock's own document; an inline box never grows to fit it.

## 11. Authoring & Verification Loop

1. `bun run tavern card types <card.yaml> --out tavern.d.ts` — generate card-specific `State`, `Theaters`, `CatalogMap` and the whole `window.tavern` API for IDE completion and `tsc --noEmit` over each view's script.
2. `bun run tavern card view <card.yaml> --views [--scenario <file>] [--json]` — inspect each view offline (no HTML execution, no LLM calls): where it mounts and the box it gets there, resolved from `frame` and the defaults (`hud (状态栏) [inline/latest, height 112px]: mounted`, `hud (小屋状态) [side dock, width 300px, weight 1]: mounted consumes=[options]`, `letters (信) [stream]: mounted`), and whether it mounts at that state and why not; pass `--json` for the resolved `frame` and the full projected snapshots, `history` included. A card with no greetings has no opening to read: give it a scenario. The client's clamps (the 42% column, the `35dvh` band, the narrow drawer) apply on top.
3. `bun run tavern card test <card.yaml> <scenario.yaml>` — run headless scenarios, including `action` steps (a turn moved by the card's `act`, as `tavern.advance({ action })` sends it) and `act` steps (in place, as `tavern.act`).
4. Look at each view in a browser at its declared box (a stream or a stage at the reader's size), at a phone width and a desktop width, in the host's light and dark.
