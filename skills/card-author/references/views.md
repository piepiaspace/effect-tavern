# Card Frontend Views (`ViewSpec` / Frontend Provider)

Source of truth: `packages/runtime/src/frontend/{schema,placement,protocol,history,project,document,dts}.ts`, `packages/client/src/frontend/{host.ts,snapshot.ts,surfaces.tsx,shell-surfaces.tsx}`.

## 1. Overview

A card's `views` run inside an isolated `<iframe sandbox="allow-scripts">` with strict CSP (`connect-src 'none'`). Views never reach any LLM. Each view is a standard web document (HTML, CSS, and JS/TypeScript transpiled via `sucrase`, or a full single-file `<!doctype html>` app) reading story state from `window.tavern` and issuing the same story commands as the HTTP API and CLI.

- **Zero-view cards** play natively through the host reader, `<Theater>`, and Readings page.
- **Prefer a theater before a view.** Collapsible side text under a turn (`surface: "theater"`) and suggested reply chips above the input (`surface: "composer"`) render natively. Add a view when the card needs custom visual rendering or direct interaction: a status strip, portrait/map panel, custom reading layout, or game screen.

Four surfaces, ordered by how much of the reader they occupy:

| Surface  | What it occupies                                                       | Exemplar                                               |
| :------- | :--------------------------------------------------------------------- | :----------------------------------------------------- |
| `inline` | A fixed-size box inside the reading column (latest turn or per turn)   | [inline-strip.yaml](../examples/inline-strip.yaml)     |
| `dock`   | A companion panel beside, above, or below the reading flow             | [status-view.yaml](../examples/status-view.yaml)       |
| `stream` | The reading flow itself, framed by the host's top bar, composer & dock | [stream-letters.yaml](../examples/stream-letters.yaml) |
| `stage`  | The entire reader viewport, optionally from the empty story onward     | [stage-caravan.yaml](../examples/stage-caravan.yaml)   |

## 2. Schema (`ViewSpec`)

```yaml
views:
  - id: hud
    label: 状态栏
    surface: inline # "inline" (default) | "dock" | "stream" | "stage"
    dock: side # dock only: "side" (default) | "top" | "bottom"
    frame: { height: 220 } # inline or dock box (§3)
    residency: latest # inline only: "latest" | "past" | "turn"
    chrome: minimal # stage only: "default" | "minimal"
    mountOnEmpty: true # dock, stream, or stage (§4)
    history: 20 # turn count or "all" (§7)
    when: { path: hp, op: gt, value: 0 }
    consumes: [inner, options]
    html: '<section id="app"></section>'
    css: ""
    script: |
      const render = (snap: typeof tavern.current) => { /* ... */ }
      render(tavern.current)
      tavern.subscribe(render)
```

Surface-specific fields (`dock`, `chrome`, `mountOnEmpty`, and inapplicable `frame` keys) error in `card check` when declared on another surface (`views.<id>.chrome`); non-`latest` `residency` off `inline` warns. A card may declare at most one `stream` and at most one `stage`.

## 3. Surfaces & Frames

Inline views and docks declare their box via `frame`; the host never measures document content, and the `<iframe>` fills 100% × 100% of its box.

| Surface                        | `frame` fields                  | Box                                                                            | Default       |
| :----------------------------- | :------------------------------ | :----------------------------------------------------------------------------- | :------------ |
| `inline`                       | `height` or `aspect` (pick one) | Full reading-column width; `aspect` (`W/H` or number) derives height from that | `height: 240` |
| `dock` (`dock: side`)          | `width`, `weight`               | Column spanning reader height                                                  | `width: 340`  |
| `dock` (`dock: top \| bottom`) | `height`, `weight`              | Band spanning reader width                                                     | `height: 180` |
| `stream`                       | none                            | Reading-flow slot between host top bar and composer                            | —             |
| `stage`                        | none                            | Full reader viewport                                                           | —             |

`width`, `height`, and `weight` are positive finite numbers (pixels / flex share); `aspect` is a positive number or `"W/H"` string (`16/9`).

- **`surface: "inline"`** (default): fixed box in the reading flow so turns never cause layout shift; overflow scrolls inside the view document.
  - `residency: "latest"` (default when `consumes` is empty): stays mounted in a stable tail slot across streaming, `record` settlement, and new turns without reloading.
  - `residency: "turn"` (default when `consumes` is non-empty): mounts on each turn carrying a consumed theater value (viewport-virtualized via `IntersectionObserver`).
  - `residency: "past"`: mounts only on earlier turns (disjoint from `latest`, so a `latest` view and a `past` view can consume the same theater).
  - `turn` and `past` views are read-only (`snapshot.view.interactive === false`).
- **`surface: "dock"`**: companion panel reading the head turn.
  - `side`: side column up to 42% of the panel on wide screens (`≥ 72rem`). Below `72rem`, the host turns it into an overlay drawer toggled from the top strip, scrim click, or Escape outside the iframe; the iframe stays mounted across drawer toggles and breakpoint resizes so script state and playing audio survive.
  - `top` / `bottom`: horizontal band up to `35dvh` tall.
  - Multiple docks in one slot take the largest declared extent and divide space by `weight` (default `1`).
- **`surface: "stream"`**: single persistent document replacing the host reading flow across turns and checkouts while keeping the host top bar, composer, and docks. Draws turns, player lines, consumed `turn.theaters`, streaming `draft`, and turn actions (swipe, retry, sibling versions). Declare `history` (§7) and update one DOM node per turn via `history:delta`.
- **`surface: "stage"`**: full-screen view reading the head turn and optional `history`.
  - `chrome: "minimal"` replaces the host top bar and side rail with one small capsule in the top right corner: in-flight status + Stop, sidebar, Timeline, Inspector, readings, any error your views threw, and (once a turn exists) the native reader; a failed run is reported under it. Keep that corner free of your own controls. `"default"` keeps the host chrome around the stage.

## 4. The Empty Story (`mountOnEmpty`)

Before any turn commits, `snapshot.turn` is `null`, `snapshot.state` is `state.initial`, `snapshot.derived` is `logic.derive(state.initial)`, and `history` is `[]`. Inline views never mount on an empty story. A `dock`, `stream`, or `stage` mounts there when `mountOnEmpty: true` and its `when` holds on `state.initial`, letting the view open the story itself:

- `tavern.greet({ greeting })` commits one of the card's greetings (e.g., a cover page in [stream-letters.yaml](../examples/stream-letters.yaml)).
- `tavern.advance({ action })` commits the first turn via `card.logic.act` (e.g., character creation in [stage-caravan.yaml](../examples/stage-caravan.yaml)), previewed live with `tavern.previewAct` (§8).

Cards with `greetings: []` and a `stage` must set `mountOnEmpty: true` to provide an opening screen.

## 5. Neutral Document & Collapsible Folds

The host injects only the CSP `<meta>` and the `window.tavern` bridge script—zero CSS resets, margins, fonts, or host variables.

- **Shorthand** (`html` without `<!doctype html>`, plus optional `css` and `script`): wrapped in an HTML5 shell (`charset="utf-8"`, `viewport`, your `<style>`, your `<body>` markup, then your `<script>`). Browser defaults apply (`body { margin: 8px }`), so reset `html, body { height: 100%; margin: 0; }` when filling the box.
- **Full document** (`<!doctype html>` or `<html>`): hosted verbatim with CSP and bridge prepended in `<head>`.

**Folds inside a view:** `<details>` folds expand inside the view's own scrolling viewport without resizing `frame`. Place collapsible sections in a `side` dock, mutate DOM nodes in place across snapshots so user open/closed state persists, and prevent scrollbar width jumps with `scrollbar-gutter: stable` or `scrollbar-width: none`. Folds that should push the main reading column open belong in a native `theater`.

## 6. Light & Dark (`colorScheme`)

The host exposes `tavern.current.theme.scheme` (`"light" | "dark"`) and fires `theme:change` + `subscribe`. Always mirror the scheme onto `document.documentElement.style.colorScheme`, even on fixed-palette views:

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

- **Opaque-canvas gotcha:** An iframe stays transparent only while its document `color-scheme` matches the host page. If they mismatch, Chrome and WebKit paint an opaque white or black canvas behind rounded corners.
- **WebKit quirk:** CSS `color-scheme: light dark` alone resolves against the OS setting in Safari/WKWebView rather than the host reader's theme toggle; setting `style.colorScheme` in JS keeps them matched.

## 7. Reading the Story (`FrontendSnapshot`)

`tavern.current` is populated synchronously before line 1 of your script runs. Generate exact TypeScript definitions for `State`, `Theaters`, and `CatalogMap` with `bun run tavern card types <card> --out tavern.d.ts`.

| Field                                 | Contents                                                                                                                                |
| :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------------------------- |
| `view`                                | `{ id, surface, latest, interactive }`                                                                                                  |
| `revision`                            | Story revision this snapshot was projected from (attached automatically to every write)                                                 |
| `status`                              | `{ phase, busy, streaming, runId, plan? }` (`runId` is `null` when idle)                                                                |
| `state`, `derived`, `meta`            | Settled state at `turn` (`x-hidden` included), `logic.derive` output, and field metadata (`state.initial` when empty)                   |
| `value`                               | Value of the single consumed theater on `turn` (when `consumes` has length 1)                                                           |
| `turn`                                | Committed turn (`null` on empty story); `turn.siblings` lists sibling versions under its parent (`tavern.checkout(id)` switches branch) |
| `draft`                               | In-flight run writing a turn (`null` when idle or on past-turn views)                                                                   |
| `history`                             | Committed path up to `turn`, oldest first, when `history` is declared                                                                   |
| `names`, `media`, `composer`, `theme` | Expanded names, resolved media map, host composer `{ text, note }`, `{ scheme }`                                                        |

**`turn` ⊥ `draft`:** `turn` holds only committed turns (`{ id, parentId, number, siblings, heading?, input, prose, proseStatus, theaters, told, events, sources, illustrations, audio, over? }`, `number` 1-based from root). An active generation lives exclusively in `draft` (`{ runId, parentId, targetNumber, phase, input, text, nodeId, events, told, state, derived }`) until prose settles. `draft.state` and `draft.derived` are `null` until the turn's node is written, then hold that turn's state (an `advance({ action })` resolves its dice before the first word), so draw gauges from `draft?.state ?? state`. Render `draft` at `targetNumber`: on a swipe, reword, or edit of an earlier turn, `draft` replaces turns at `targetNumber` and below while streaming via `draft:delta`, then lands via `history:delta` (`id === draft.nodeId`) while `record`/theaters finish under `status.busy`.

**Pictures and sound on a turn:** `turn.illustrations` and `turn.audio` come resolved for the page. Draw them from there; prose never holds an address or a placeholder.

| On the turn                          | From                                        | Fields                                                                  | Open it large                            |
| ------------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------- | ---------------------------------------- |
| `illustrations`, `kind: "catalog"`   | A theater's pick from the card's `catalogs` | `catalog`, `id`, `afterParagraph`, `label`, `src?`, `aspect?`, `focus?` | `tavern.lightbox(ill.catalog, ill.id)`   |
| `illustrations`, `kind: "generated"` | A media companion                           | `itemId`, `agent`, `hash`, `afterParagraph`, `label`, `src?`, `aspect?` | `tavern.lightbox(ill.agent, ill.itemId)` |
| `audio`                              | A media companion                           | `itemId`, `agent`, `hash`, `label`, `src?`                              | Play it when the player asks             |

- **They land late.** A companion works after the turn, so its picture reaches a turn already drawn: that turn alone comes in `history:delta` under `amended` (a view with no `history` reads it off the next snapshot's `turn`). The same happens when an item is made again (same `itemId`, new `hash` and `src`) and when it is taken off (gone from the list). Key each element by `itemId`, change its `src` in place, and leave the rest of the turn alone.
- **Hold the reader's place.** Give a picture its box from `aspect` before it loads, and put the scroll back where it was when something lands above. [`stream-letters.yaml`](../examples/stream-letters.yaml) does both (`drawKept`, `holdPlace`).
- **No `src`** means this host has no address for the item: draw nothing for it. `aspect` and a `label` with words in it are not promised on a generated item.
- **`afterParagraph` counts what the reader sees as paragraphs**, from 1. Blank lines part paragraphs, and in plain prose each line break does too, unless the line ends in two spaces or a backslash. A fenced block, list, quote or table is one. To place pictures between paragraphs, split `turn.prose` that way; to set them under the turn, ignore it.
- **Types:** `tavern.d.ts` types `lightbox` by the card's catalogs. For a generated picture, call it as `(tavern.lightbox as (role: string, item: string) => void)(ill.agent, ill.itemId)`.

**Events:** what changed in one frame arrives together. `tavern.current` is updated whole first, then each event fires (`tavern.on`), then every `tavern.subscribe(fn)` runs once.

| Event             | Payload                                                                                    |
| :---------------- | :----------------------------------------------------------------------------------------- |
| `snapshot`        | `{ reason: "init" \| "update" \| "checkout" \| "resync", snapshot }`                       |
| `history:delta`   | `{ from, to, dropped, amended, added }` (emitted before its companion `"update"` snapshot) |
| `draft`           | Current `draft` object or `null`                                                           |
| `draft:delta`     | `{ runId, delta, text }`                                                                   |
| `status:change`   | Updated `status`                                                                           |
| `state:patch`     | `{ patches, before, after, derived, meta, events }` from an in-place `act` or `setField`   |
| `theater:update`  | `{ theaterId, value }`                                                                     |
| `theme:change`    | `{ scheme }`                                                                               |
| `composer:change` | `{ text, note }`                                                                           |

**Incremental `history`:** `history: n` loads the last `n` turns initially (`"all"` loads the whole path) and maintains `tavern.current.history` via deltas (`dropped`, `amended`, `added`), resyncing automatically on `checkout` or gap. Use `tavern.earlier(count)` to prepend older turns on scroll, and `tavern.foldHistory(list, delta)` for custom arrays:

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

## 8. Acting on the Story

Writes require `view.interactive === true` (where the view stands; it does not change during a run, so disable buttons on `status.busy`) and attach `current.revision` automatically. Each returns a Promise of the new snapshot or rejects with `Error & { code }`: `"stale-revision"` (story moved ahead; host pushes a fresh snapshot—redraw and let the player act again rather than auto-retrying), `"busy"`, or `"rejected"`.

| Write                                                                   | Effect                                                                                    |
| :---------------------------------------------------------------------- | :---------------------------------------------------------------------------------------- |
| `advance({ parent?, input?, action?, facts?, prose?, stages? })`        | Commits a new turn under `parent` (defaults to head; `null` opens root on empty story)    |
| `act(type, payload?)`                                                   | Runs `card.logic.act` in place on the head turn (`amendments`)                            |
| `setField(patches, nodeId?)`                                            | Applies player state edits (refused if touching `x-authority: logic` fields)              |
| `greet({ greeting?, patches?, note? })`                                 | Opens node `0` from a greeting or dynamic `note`                                          |
| `swipe(nodeId?)`                                                        | Reruns the turn as a new sibling under the same parent (re-rolling its action)            |
| `reword({ nodeId?, note? })`                                            | Re-narrates over the turn's established action/state with an optional director `note`     |
| `edit({ nodeId?, text?, input? })`                                      | Commits player-edited prose or input as a sibling                                         |
| `checkout(nodeId \| null)`                                              | Switches head to the newest leaf of `nodeId` (or `null` for empty story)                  |
| `retry(nodeId?)`                                                        | Retries prose in place on a failed/stopped leaf turn, keeping its settled action and plan |
| `demand(theaterId, nodeId?)`                                            | Runs an on-demand theater                                                                 |
| `setNote({ key, summary, body }, nodeId?)` / `forgetNote(key, nodeId?)` | Writes or deletes a branch memory note                                                    |
| `perform(command)`                                                      | Sends a raw story command (`{ kind, node?, … }`)                                          |

**Reads & host controls** (answered at once, also while a write is still running):

| Call                                            | Effect                                                                                                             |
| :---------------------------------------------- | :----------------------------------------------------------------------------------------------------------------- |
| `previewAct(type, payload?, { state?, seed? })` | Pure dry-run of `card.logic.act`; resolves `{ state, derived, patches, events, narrative?, seed }` without writing |
| `earlier(count)` / `foldHistory(list, delta)`   | Paginates older turns / folds a `history:delta` (§7)                                                               |
| `media(catalog, item)` / `media(portrait)`      | Synchronous lookup `{ id, src?, label, aspect?, focus? }` (`contract-warn` on unknown IDs)                         |
| `fill(text \| { text?, note? })`                | Populates the host composer without submitting                                                                     |
| `lightbox(catalog, item)`                       | Opens the host media lightbox; a generated picture by `(agent, itemId)` (§7)                                       |
| `stop()`                                        | Cancels the active run (`current.status.runId`) immediately, ahead of any pending write                            |
| `skipStage(stage, nodeId?)`                     | Skips one remaining stage (`"polish" \| "record" \| "theater" \| "passage"`) on the active run                     |

**`previewAct` seed alignment:** When `seed` is omitted on an empty story, `previewAct` uses the exact seed the first turn's `advance({ action })` will draw—dice rolls included. On a non-empty story, the default seed matches the head's next in-place `act`, not a new child turn.

**Bundled media (`audio`, `video`, `font`):** `tavern.media(catalog, item)?.src` returns sandbox-ready URLs with `Accept-Ranges: bytes` and CORS headers (`new Audio(src)`, `<video src>`, and `new FontFace("CardSerif", \`url("${src}")\`)`all work under`connect-src 'none'`).

## 9. Exemplars

- [`examples/inline-strip.yaml`](../examples/inline-strip.yaml) — `inline` status strip (`residency: latest`, `frame: { height: 112 }`) following host light/dark.
- [`examples/status-view.yaml`](../examples/status-view.yaml) — `side` `dock` consuming `options` with fallback chores, tabs, and `tavern.fill`, plus a per-turn `inline` radio (`residency: turn`) with a fixed walnut palette, silent until its companion has a model.
- [`examples/stream-letters.yaml`](../examples/stream-letters.yaml) — `stream` view rendering correspondence via `history:delta`, `draft` at target floor, `history: 30` + `earlier`, swipe/retry/stop, `mountOnEmpty` cover, and generated pictures and voices kept in place by `itemId`.
- [`examples/stage-caravan.yaml`](../examples/stage-caravan.yaml) — `stage` view (`chrome: minimal`, `mountOnEmpty: true`, `greetings: []`): character creation with live `previewAct` + `advance({ action })`, then road play over `history: 12`.
- [`samples/ferry/ferry.yaml`](../../../samples/ferry/ferry.yaml) — `inline` signboard with portrait (`tavern.lightbox`), bundled audio score, and tide gauge alongside a host-rendered `inner` theater.
- [`packages/runtime/test/cards/ri.yaml`](../../../packages/runtime/test/cards/ri.yaml) — `side` dock handbook with `<details>` folds consuming `inner` and `options` on the head turn while past turns fall back to native `<Theater>`.

## 10. Porting a SillyTavern Status Bar

Decompose an inline SillyTavern regex status bar into three parts:

1. **Numbers & flags** → `state` schema + `x-prompt` rules (`x-bands` for named thresholds), updated post-prose by `record` or deterministically by `logic`.
2. **Side text & reply prompts** → `theaters` (`surface: "theater"` for inner monologue/diary lines; `surface: "composer"` for suggested replies).
3. **Visual chrome** → `views` reading `state`, `meta`, and `derived` from `tavern.current` (`inline` with fixed `height` for a turn strip; `side` `dock` for persistent panels and `<details>` folds).

## 11. Authoring & Verification Loop

1. `bun run tavern card types <card.yaml> --out tavern.d.ts` — generate typed `window.tavern` definitions and typecheck view scripts with `tsc --noEmit`. `card check` already warns (`unknown-view-api`) on a `tavern.*` member or a `tavern.on` event the host does not have.
2. `bun run tavern card view <card.yaml> --views [--scenario <file>] [--json]` — verify mount status, resolved `frame`, consumed theaters, and projected snapshots offline (pass `--scenario` for cards with `greetings: []`).
3. `bun run tavern card test <card.yaml> <scenario.yaml>` — verify headless `action` and `act` flows at zero token cost.
4. Inspect in a browser at phone and desktop widths across both light and dark themes.
