# Card Frontend Views (`ViewSpec` & `window.tavern`)

## 1. Overview

Card `views` run inside sandboxed `<iframe sandbox="allow-scripts">` documents with strict CSP (`connect-src 'none'`). Views are never sent to any LLM. Each view is standard HTML, CSS, and JS/TypeScript (transpiled automatically, or a full `<!doctype html>` document) reading story state from `window.tavern` and issuing the same story commands as the HTTP API and CLI.

- **Zero-view cards** play natively through the host reader, native theaters, and readings view.
- **Prefer a native theater when text or chips suffice.** Side text under a turn (`surface: "theater"`) and reply chips above the composer (`surface: "composer"`) render natively. Add a view when the card needs custom visual layout, media playback, or direct interactive controls.

## 2. Minimal Valid `ViewSpec` & Surface Matrix

A minimal, zero-state `inline` view that passes `tavern card check` as-is:

```yaml
views:
  - id: turn-number
    surface: inline
    frame: { height: 56 }
    html: '<div id="out"></div>'
    css: "html, body { margin: 0; font: 14px/1.4 system-ui; color: light-dark(#222, #eee); }"
    script: |
      const out = document.getElementById("out")!
      const render = (s: typeof tavern.current) => {
        document.documentElement.style.colorScheme = s.theme.scheme
        out.textContent = `Turn ${s.turn?.number ?? 0}`
      }
      render(tavern.current)
      tavern.subscribe(render)
```

Surface-specific fields declared on the wrong surface fail `card check` (`bad-view`). A card may declare at most one `stream` and at most one `stage`.

| Field              | `inline` (default)                                                                                 | `dock`                                                                                        | `stream`                      | `stage`                       |
| :----------------- | :------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------- | :---------------------------- | :---------------------------- |
| `dock`             | forbidden                                                                                          | `"side"` (default) \| `"top"` \| `"bottom"`                                                   | forbidden                     | forbidden                     |
| `frame`            | `height` **or** `aspect` (default `height: 240`)                                                   | `side`: `width` (default `340`), `weight`; `top`/`bottom`: `height` (default `180`), `weight` | forbidden                     | forbidden                     |
| `residency`        | `"latest"` (default if `consumes` empty) \| `"turn"` (default if `consumes` non-empty) \| `"past"` | `"latest"` only (others warn)                                                                 | `"latest"` only (others warn) | `"latest"` only (others warn) |
| `chrome`           | forbidden                                                                                          | forbidden                                                                                     | forbidden                     | `"default"` \| `"minimal"`    |
| `mountOnEmpty`     | forbidden                                                                                          | `boolean` (default `false`)                                                                   | `boolean` (default `false`)   | `boolean` (default `false`)   |
| `history`          | `number \| "all"`                                                                                  | `number \| "all"`                                                                             | `number \| "all"`             | `number \| "all"`             |
| `when`, `consumes` | allowed                                                                                            | allowed                                                                                       | allowed                       | allowed                       |

## 3. Surfaces, Frames & Responsive Boundaries

The host never measures iframe content; every `inline` and `dock` box uses its declared `frame`, and the iframe fills 100% × 100% of that box (overflow scrolls inside the view). `width`, `height`, and `weight` are positive finite numbers; `aspect` is a positive number or `"W/H"` string.

- **`inline`:** fixed box in the reading column so turns never shift layout.
  - `residency: "latest"` stays mounted across streaming, `record` settlement, and new turns without reloading.
  - `residency: "turn"` mounts per turn that carries a consumed theater value (viewport-virtualized via `IntersectionObserver`).
  - `residency: "past"` mounts only on earlier turns (disjoint from `latest`, so a `latest` view and a `past` view can consume the same theater).
  - `turn` and `past` views are read-only (`snapshot.view.interactive === false`).
  - **Empty-array gotcha:** a consumed theater that resolves to `[]` is still defined (`!== undefined`), so a `residency: "turn"` view consuming it will still mount. Either gate the theater/schema so empty turns emit nothing, or render an empty array cleanly inside the view.
- **`dock`:** companion panel reading the head turn.
  - `dock: "side"` sits beside the reader up to 42% width on wide screens (`≥ 72rem`). Below `72rem`, the host moves it into an overlay drawer while keeping the iframe mounted across toggles and resizes.
  - **Narrow-screen `consumes` gotcha:** if a `side` dock puts a `surface: "composer"` theater in `consumes`, the host hides its native chips above the input box. On screens `< 72rem`, those options disappear from the main view into the drawer, and calling `tavern.fill()` from inside the drawer does not automatically close it. Keep essential reply chips native unless the card intentionally owns the whole interaction surface.
  - `dock: "top"` / `"bottom"` spans reader width up to `35dvh` tall. Multiple docks in one slot share space by `weight` (default `1`).
- **`stream`:** single persistent document replacing the host reading flow while keeping the host top bar, composer, and docks. Declare `history` and update one DOM row per turn via `history:delta`.
- **`stage`:** full-viewport view. `chrome: "minimal"` replaces the top bar and side rail with a small floating capsule in the top-right corner (status/Stop, sidebar, Timeline, Inspector, view errors, and return to native reader); keep that corner clear of your own controls.

## 4. Empty Story (`mountOnEmpty`)

Before any turn commits, `snapshot.turn` is `null`, `snapshot.state` is `state.initial`, `snapshot.derived` is `logic.derive(state.initial)`, and `history` is `[]`. Inline views never mount on an empty story. A `dock`, `stream`, or `stage` mounts when `mountOnEmpty: true` and its `when` holds on `state.initial`:

- Call `tavern.greet({ greeting })` to open from a card greeting.
- Call `tavern.advance({ action })` to open the first turn via `card.logic.act` (optionally previewed live with `tavern.previewAct`).
- Cards with `greetings: []` and a `stage` must set `mountOnEmpty: true` so players have a reachable start screen.

## 5. Document Shell, Folds & Light/Dark (`colorScheme`)

The host injects only the CSP `<meta>` and `window.tavern` bridge—no CSS resets or host variables.

- **Shorthand** (`html` without `<!doctype html>`, plus optional `css` and `script`) is wrapped in an HTML5 shell; browser defaults apply (`body { margin: 8px }`), so reset `html, body { height: 100%; margin: 0; }` when filling the box.
- **Full document** (`<!doctype html>` or `<html>`) is hosted verbatim with CSP and bridge prepended in `<head>`.
- **Folds:** `<details>` elements scroll inside the view's own box without resizing `frame`. Mutate DOM nodes in place across snapshots to preserve open/closed state, and use `scrollbar-gutter: stable` or `scrollbar-width: none` to avoid width jumps.
- **Theme sync:** always mirror `snap.theme.scheme` (`"light" | "dark"`) onto `document.documentElement.style.colorScheme` in JS, even on fixed-palette views. A mismatched `color-scheme` causes browsers to paint an opaque white/black canvas behind rounded corners, and CSS `color-scheme: light dark` alone follows the OS rather than the reader toggle in Safari/WKWebView.

## 6. Snapshots (`FrontendSnapshot`), `turn ⊥ draft` & Events

`tavern.current` is populated synchronously before line 1 of your script runs.

| Field                                 | Contents                                                                                                              |
| :------------------------------------ | :-------------------------------------------------------------------------------------------------------------------- |
| `view`                                | `{ id, surface, latest, interactive }`                                                                                |
| `revision`                            | Story revision for this snapshot (attached automatically to writes)                                                   |
| `status`                              | `{ phase, busy, streaming, runId, plan? }` (`runId` is `null` when idle)                                              |
| `state`, `derived`, `meta`            | Settled state at `turn` (`x-hidden` included), `logic.derive` output, and field metadata (`state.initial` when empty) |
| `value`                               | Value of the single consumed theater on `turn` (when `consumes` has length 1)                                         |
| `turn`                                | Committed turn (`null` when empty); `turn.siblings` lists sibling versions under its parent                           |
| `draft`                               | In-flight turn (`null` when idle or on past-turn views)                                                               |
| `history`                             | Committed path up to `turn`, oldest first, when `history` is declared                                                 |
| `names`, `media`, `composer`, `theme` | Expanded names, resolved media map, host composer `{ text, note }`, `{ scheme }`                                      |

**`turn` ⊥ `draft`:** `turn` holds committed turns only (`{ id, parentId, number, siblings, heading?, input, prose, proseStatus, theaters, told, events, sources, illustrations, over? }`, 1-based `number` and `afterParagraph`). An in-flight run lives in `draft` (`{ runId, parentId, targetNumber, phase, input, text, nodeId, events, told, state, derived }`). `draft.state` and `draft.derived` become non-null once the turn's node is written (before prose streams on `advance({ action })`), so draw live meters from `draft?.state ?? state`. Render `draft` at `targetNumber` (replacing turns at `targetNumber` and below during swipe/reword/edit).

**Events:** `tavern.current` updates whole first, then matching `tavern.on(...)` listeners fire, then `tavern.subscribe(fn)` runs once per frame:

- `snapshot`: `{ reason: "init" | "update" | "checkout" | "resync", snapshot }`
- `history:delta`: `{ from, to, dropped, amended, added }` (fires before its companion `"update"` snapshot)
- `draft`: current `draft` or `null`
- `draft:delta`: `{ runId, delta, text }`
- `status:change`: updated `status`
- `state:patch`: `{ patches, before, after, derived, meta, events }` (in-place `act` or `setField`)
- `theater:update`: `{ theaterId, value }`
- `theme:change`: `{ scheme }`
- `composer:change`: `{ text, note }`

**Paginating `history` with `tavern.earlier(n)`:** `history: n` loads the last `n` turns (`"all"` loads the whole branch) and updates via `history:delta`. When loading older turns on upward scroll, wait for the prepended rows to render, restore `scrollTop`, and let the next animation frame settle before checking whether to request another page—never recurse synchronously in a loop or you will fetch the entire history at once. Use `tavern.foldHistory(list, delta)` when maintaining a separate array.

## 7. Commands, `previewAct` & Media

Writes require `view.interactive === true` (disable controls on `status.busy`) and reject with `Error & { code }`: `"stale-revision"` (redraw from the pushed fresh snapshot rather than auto-retrying), `"busy"`, or `"rejected"`.

| Write command                                                           | Effect                                                                                 |
| :---------------------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| `advance({ parent?, input?, action?, facts?, prose?, stages? })`        | Commits a new turn under `parent` (defaults to head; `null` opens root on empty story) |
| `act(type, payload?)`                                                   | Runs `card.logic.act` in place on the head turn (`amendments`)                         |
| `setField(patches, nodeId?)`                                            | Applies player state edits (refused if touching `x-authority: "logic"`)                |
| `greet({ greeting?, patches?, note? })`                                 | Opens node `0` from a greeting or dynamic `note`                                       |
| `swipe(nodeId?)`                                                        | Reruns the turn as a sibling (re-rolling its action)                                   |
| `reword({ nodeId?, note? })`                                            | Re-narrates over the turn's settled action/state with optional `note`                  |
| `edit({ nodeId?, text?, input? })`                                      | Commits player-edited prose or input as a sibling                                      |
| `checkout(nodeId \| null)`                                              | Switches head to the newest leaf of `nodeId` (or `null` for empty story)               |
| `retry(nodeId?)`                                                        | Retries prose in place on a failed/stopped leaf, keeping its settled action and plan   |
| `demand(theaterId, nodeId?)`                                            | Runs a `trigger: "demand"` theater                                                     |
| `setNote({ key, summary, body }, nodeId?)` / `forgetNote(key, nodeId?)` | Writes or deletes a branch note                                                        |
| `perform(command)`                                                      | Sends a raw story command                                                              |

| Read / host control                             | Effect                                                                                                                                                                                                                                  |
| :---------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `previewAct(type, payload?, { state?, seed? })` | Pure dry-run of `card.logic.act` → `{ state, derived, patches, events, narrative?, seed }`. On an empty story, default `seed` matches the first `advance({ action })`; on a non-empty story, it matches the head's next in-place `act`. |
| `earlier(count)` / `foldHistory(list, delta)`   | Prepends older turns / folds a `history:delta`                                                                                                                                                                                          |
| `media(catalog, item)` / `media(portrait)`      | Synchronous lookup `{ id, src?, label, aspect?, focus? }` (sandbox-ready URLs with range/CORS headers work for `Audio`, `<video>`, and `FontFace` under `connect-src 'none'`)                                                           |
| `fill(text \| { text?, note? })`                | Populates host composer without submitting                                                                                                                                                                                              |
| `lightbox(catalog, item)`                       | Opens host media lightbox                                                                                                                                                                                                               |
| `stop()` / `skipStage(stage, nodeId?)`          | Cancels active run / skips `"polish" \| "record" \| "theater" \| "passage"`                                                                                                                                                             |

## 8. Typechecking & Offline Inspection

1. `tavern card types <card.yaml> --out tavern.d.ts` — generate typed `window.tavern` definitions (`State`, `Theaters`, `CatalogMap`) for `tsc --noEmit`. `card check` also warns (`unknown-view-api`) on unknown `tavern.*` members or events.
2. `tavern card view <card.yaml> --views [--scenario <file>] [--json]` — checks mount conditions, resolved `frame` boxes, consumed theaters, and projected snapshots offline (pass `--scenario` for cards with `greetings: []`). **This does not execute browser DOM, CSS, or JS**; always test views in the live client across desktop and narrow widths and both light and dark themes.
