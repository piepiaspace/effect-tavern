# Card Schema & Runtime Reference

This reference documents every `Card` field, stage visibility boundary, state/logic contract, and static lint rule.

## Stage Visibility Matrix

| Card field                                                    | Stages that read it                                                                                                                                                                                |
| :------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persona`, head `lore` (`activation: "always"`, `at: "head"`) | Shared `<standing_context>` prefix across LLM stages. `lookup` also receives `<scene>`, `<input>`, and candidates.                                                                                 |
| Tail `lore` (`activation: "always"`, `at: "tail"`)            | `narrate` tail only (`<writing_tail>`); static, unsectioned, model-readable.                                                                                                                       |
| `fiction`                                                     | `narrate` only.                                                                                                                                                                                    |
| `lore` (`text` / `layers`, `sections`)                        | `lookup` (catalog/search/read), `gate` (offers), `narrate` (delivered text).                                                                                                                       |
| `state` (`schema`, `x-prompt`)                                | `record` (writes free fields; host normalizes, validates, stores RFC 6902 patches); visible fields reach `narrate` in `<turn_state>`; `Cond`, `views`.                                             |
| `logic`                                                       | Host only (never sent to models): `normalize` on `record`/`act` (not player `setField`), `derive` on fold (`derived.<key>`), `act(state, action, { random })` (`narrative` → `<world_interlude>`). |
| `theaters`, `catalogs`                                        | One `record`-phase call per active theater (`inputPhase: "scene"` beside `record`, `"postState"` after it).                                                                                        |
| `guard` (required; `[]` for none)                             | Post-prose paragraph constraint review via `DecisionModel` (ignores `polish` length floor).                                                                                                        |
| `lexicon`                                                     | `polish` only (non-dialogue rewrites when prose ≥ 200 chars).                                                                                                                                      |
| `greetings`                                                   | Node `0` (`patches`/`events` open state; `note` runs dynamic opening).                                                                                                                             |
| `passages`                                                    | Post-`record` transition node (first-match `when`; `patches`/`events`, `boundary`, `end`).                                                                                                         |
| `media`, `views`                                              | Host validation and client rendering only (never sent to models).                                                                                                                                  |
| `storybook`                                                   | Active knots in `narrate` `<storybook>` (0ms); `diverts` evaluated post-`record` (`when` 0ms, `cue` via `DecisionModel`).                                                                          |
| `pipeline` (card, knots)                                      | Boolean stage switches resolved after `logic.act` and pure `when` diverts; closed stages make zero calls.                                                                                          |
| `title`, `summary`, `creator`, `version`, `source`            | Card-page metadata only (never sent to models).                                                                                                                                                    |

---

## Top-Level Structure & Required Keys

Every `Card` must declare five keys: `id`, `fiction`, `greetings`, `lore`, and `guard` (use `[]` for unused lists). Every other top-level key is optional: `title`, `summary`, `creator`, `heading`, `version`, `source`, `persona`, `passages`, `state`, `logic`, `over`, `pipeline`, `storybook`, `views`, `catalogs`, `theaters`, `media`, `lexicon`, `names`.

Decoding is strict: any unknown key fails with `schema` at its exact path.

---

## 1. `persona`, `names` & Standing Entries

### `persona` and `names`

- Omit `persona` to let the player's default persona apply. Supply `persona: { name?, text? }` only for a card-default identity the player can replace or clear as a whole. Names and profiles never mix across personas.
- A text-only `persona` (`{ text: "..." }`) displaces the player's default name; if the card uses `{{user}}`, it stays unbound while active (`unnamed-persona` warning).
- Keep shared world facts that must survive a persona swap in standing head `lore` (`activation: "always"`, `at: "head"`) rather than in `persona`, so `lookup`, `narrate`, `record`, `theater`, and `guard` all see them. Put opening situation details in `greetings`, and replaceable identity details in `persona`.
- `names` holds a single-pass `{{key}}` macro table (`unfilled-name` warning, `unsupported-macro` error). `user` is reserved for the active persona's name (`reserved-name` error if declared in `names`). Unbound holes stay literal.

### Standing Entries & Writing Packs

Card `lore` and writing-pack `entries` share the same core `Entry` fields: `{ id, title?, summary?, judge?, sections?: [{ id, title?, text }], access?, activation?, residency?, at?, enabled? }`.

- **Fixed head entries** (`activation: "always"`, default `at: "head"`, `access.model !== false`) enter `<standing_context>`; any `sections` remain available to `lookup`.
- **Fixed tail entries** (`activation: "always"`, `at: "tail"`, `access.model !== false`) must be static and unsectioned; they enter `narrate`'s `<writing_tail>` only (`bad-section` if sectioned or gated).
- **Writing packs** (`Layer`, `.pack.json` / `.yaml`): a story mounts at most one pack. Pack `on_demand` entries default to `access: { model: true, player: true }` (card `lore` defaults to `{ model: true, player: false }`). Pack entries may carry a bounded palette `tag` (`perspective` ≤ 4, `echo` ≤ 2, `agency` ≤ 2, `length` ≤ 3; at most one enabled per tag). Validate with `tavern pack check <file>`.

---

## 2. `fiction`, `when`, `condition` & `group`

`fiction` is an array of `Fragment`: `{ id, label?, text?, role?, enabled?, when?, condition?, group?, at? }`.

- `label` names the fragment on the card page without exposing `text`.
- `when` turns a fragment into a state-gated band. Keep band prose descriptive of current posture rather than ordering the character to reject every player approach, so state transitions remain reachable in play.
- `at` places the fragment at `head` (default shared prefix) or `tail` (end of `narrate` request only).
- **`condition` (on `fiction` and `lore`):** one plain-language sentence describing when the entry applies, in the author's language and the story's own terms (never raw expressions like `count >= 2`). The workshop displays and edits `condition` instead of raw `Cond`; runtime stages never read it.
  - Every `when`, `unlock`, or `offer` you add or change requires a matching `condition` in the same edit (`missing-condition` warning otherwise).
  - On layered `lore`, one `condition` summarizes what opens the entry and its deeper layers.
  - An entry with a `condition` over `when: { any: [] }` (fiction) or `unlock: { any: [] }` (lore) is an unwired author wish (`unwired-condition` warning). Wire it by replacing the gate and declaring any needed `state` without rewriting the author's sentence.
- **`group`:** shared label for two or more gated entries that split one state dimension (for example, bands of one meter or phases of a clock), so the workshop folds them together without affecting order or gating.

---

## 3. `greetings` & `passages` (`boundary`)

### `greetings`

`[{ title?, text?, note?, patches?, events? }]` — each entry must provide `text`, `note`, or both (`empty-greeting` error).

- `title`: one-line label in the opening picker; never sent to models.
- `text` alone commits verbatim at zero cost. `note` (or player note / `x-start`) runs `narrate` over the opened state.
- Put shared baseline values in `state.initial`, and per-opening differences in `greetings[n].patches` (RFC 6902) and `greetings[n].events` (reaching turn 1's `gate`). Rerunning `record` never overwrites node `0` patches.

### `passages`

`[{ when: Cond, text?, note?, patches?, events?, boundary?: "chapter" | "reset", end?: boolean }]`

- Evaluated first-match-wins, non-reentrantly, after `record` commits.
- Patches assign values directly; to count transitions, append to an array (`{ op: add, path: /log/-, value: ... }`) and count it in `logic.derive`.
- `end: true` ends the story at the passage node (`over: "passage"`).
- **`boundary`:**
  - Omit to stay in the current chapter.
  - `"chapter"`: resets recent transcript, `window`-resident lore, and `echo` / motifs; keeps `state`, `lore` unlock floors, `permanent` lore, branch notes, and history lookups (automatic `dream` checks immediately).
  - `"reset"`: starts a clean memory epoch (loop/rebirth); notes, history lookups, and pre-reset state diffs stop at the transition. Only `state`, `permanent` lore, and `lore` unlock floors cross over.

---

## 4. `state`, `x-hidden`, `x-authority` & `logic`

### `state`

`{ schema, initial }` — one JSON Schema (draft 2020-12) object tree for the story: bounded integers, numbers, enums, booleans, strings, closed objects, arrays, and maps (`additionalProperties`). `initial` must validate against `schema`.

Top-level state keys `state`, `derived`, `lore`, and `meta` are reserved (`reserved-path` error).

### `x-*` Annotations

- `x-label`: human-readable field name (defaults to dotted path). Give every field the player or author sees an `x-label`.
- `x-group`: status-panel section grouping.
- `x-start: true`: player-editable when opening a story (cannot combine with `x-hidden`).
- `x-bands: [{ id, min, label }]` (on numeric fields): exposes `meta.<path>.band` / `bandLabel` and `{ path, band }` conditions.
- `x-view: "gauge" | "scale"`: overrides default UI meter (`enum` → `steps`; bounded integer → `scale` when `min < 0` or ≥ 2 cuts, else `gauge`; everything else → `value`).
- `x-prompt`: concise rubric for `record` on a free subtree. Name observable deeds, their deltas, any emitted events, and explicitly state what keeps the current value unchanged on quiet turns (`state-prompt-baseline` warning on short unanchored prompts). For latching booleans whose threshold shares a turn with a `lore` `offer`, explicitly state that an unanswered or pending turn leaves the flag unchanged.
- `x-fold: "append"` (on an array): appends `record` items instead of replacing the array.
- `x-catalog: "<id>"` (on a string): constrains `record` to currently open item IDs from catalog `<id>`.

### `x-hidden` vs. `x-authority: "logic"`

- **`x-hidden: true`** controls **visibility**: omitted from the status panel and `<turn_state>`, yet folded normally, readable by `Cond`, `logic`, and `views`, and writable by `record` unless also `x-authority: "logic"`.
- **`x-authority: "logic"`** controls **write ownership**: owned by `card.logic` (`act`, `normalize`). `record` reads the current value and cannot write it; player `setField` edits altering it are refused. Mixed ownership is normal: mark only the fields you want protected from `record` and manual edits.
- **Container rules for `x-authority: "logic"`:**
  - On a **container** (object, nullable object, array, `additionalProperties` map, union): `card.logic` alone creates, replaces, and deletes the container and its subtree.
  - On a **leaf inside an unmarked container**: `record` and `setField` may create, edit, or remove the container while the harness preserves the owned leaf (changing it is refused). A `required` owned leaf inside a creatable container must declare a schema `default` or move `x-authority: "logic"` to the container (`logic-owned-uncreatable`).
  - **Arrays vs. maps:** shortening or reordering an array whose items hold owned leaves is refused (`logic-owned-in-list`). Use an ID-keyed `additionalProperties` map when `record` must remove items carrying owned fields.
  - Marking any field `x-authority: "logic"` without `act` or `normalize` in `logic` warns `logic-owned-unwritten`.

### Field Paths & `meta.<path>`

Leaves address through nullable objects, union branches, and `*` across arrays and maps (`items.*.count`), inheriting enclosing `x-group` and `x-hidden`. Read-only `meta.<path>` exposes `{ label, min?, max?, ratio?, band?, bandLabel? }` in `Cond` and `views`.

### `logic` (`normalize`, `derive`, `act`)

Optional pure QuickJS ESM module (no I/O, CPU-capped):

```js
export function normalize(next, prev) {
  return { ...next, count: Math.max(0, next.count) }
}
export function derive(state) {
  return { ready: state.count > 0 }
}
export function act(state, action, { random }) {
  if (action.type !== "step") return { state }
  return { state: { ...state, count: state.count + 1 }, events: ["stepped"] }
}
```

- **`normalize(next, prev)`**: runs on every `record` and `act` patch before schema validation (enforces clamps, conserved sums, monotonic invariants). Player `setField` / `world.patch` edits bypass `normalize` and are validated directly against `state.schema`.
- **`derive(state)`**: returns a plain JSON object exposed at `derived.<key>` in `Cond`, text interpolation, and `views`.
- **`act(state, action, { random })`**: deterministic transition for `action: { type, payload? }` with seeded `random()` in `[0, 1)`. Returns `{ state, events?, narrative? }`:
  - `state` is normalized and baked into a stored patch (never recomputed on replay).
  - `events` (`string[]`) feed `Cond`, `lore` `offer`, `passages`, and `storybook` `diverts`.
  - `narrative` (`string | string[]`) is the only mechanism output folded into `<world_interlude>` for `narrate`; omit it on quiet steps to spend zero narrator tokens.
- **Invocation modes:** `advance({ action })` creates a new rollbackable turn node (running before pure `when` diverts and plan freeze); `act(type, payload)` amends the current head node in place; `previewAct(type, payload)` runs a pure dry-run under the next deterministic seed.
- **Node settlement order:** `pre` (greeting/passage patches or turn `action`) → `record` → `amendments` (in-place `act` and player `setField` edits, in order). Rerunning `record` replaces only the `record` slice.
- **`over`:** `Cond` for deterministic rule-based termination (`over: "rule"`).

---

## 5. `lore`: `text` / `layers`, `summary` / `judge`, `unlock` / `offer` & `sections`

```yaml
lore:
  - id: archive-note
    title: <entry title>
    summary: <subject description for lookup catalog>
    judge: <yes/no relevance question>
    text: <author text> # or `layers: [<layer 1>, <layer 2>]` (mutually exclusive)
    unlock: { all: [] } # optional; defaults to always unlocked
    condition: <plain-language gate summary when gated>
```

- Provide **either** `text: string` (single layer) **or** `layers: string[]` (non-empty progressive layers), never both.
- **`unlock`** (optional; defaults to `{ all: [] }`, always unlocked): deterministic monotone access floor—one `Cond` for layer 1 or `Cond[]` (one per layer). `{ any: [] }` keeps an entry locked.
- **`offer`** (optional; defaults to `{ any: [] }`): per-turn window `Cond` over state, events, and `lore.<id>.since | shown`, opening `current + 1` for that turn.
- **`summary`**: describes the entry's subject or scope in the lookup catalog, never trigger phrasing (`lore-summary-risk` warning if it repeats the title or writes trigger rules).
- **`judge`** (model-readable `on_demand` only): one direct yes/no relevance question evaluated with title and summary as context (`lore-judge-not-question` warning if not phrased as a yes/no question). Use `unlock` for deterministic access control and `judge` for semantic relevance.
- **`sections`**: up to 8 horizontal appendices (`[{ id, title?, text }]`, unique `#`-free IDs), addressed as `card:<entry>#<section>`. Available to `lookup` once the parent is readable or resident.
- **`ContextPolicy` defaults (card `lore`):** `access: { model: true, player: false }`, `activation: "on_demand"`, `residency: "window"` (`"window" | "permanent" | "turn"`).

---

## 6. `theaters`, `inputPhase`, `catalogs` & `media`

### `theaters`

`{ id, label?, text, schema?, when?, on?, trigger?, surface?, inputPhase?, judge? }` — non-causal side outputs written by Worldkeeper from the turn's prose and public scene (undelivered lore, `x-hidden` fields, and `derived` values never reach it).

- `schema`: JSON Schema fragment (default `{ type: "string" }` for `"theater"`, `{ type: "array", items: { type: "string" }, maxItems: 4 }` for `"composer"`; custom `"composer"` schemas must still describe a string array). Supports `x-catalog` and `x-label`.
- `surface`: `"theater"` (default, renders under the turn) or `"composer"` (reply chips above the input box). Only one theater holds the native composer slot (`composer-slot` warning on extras unless consumed by a view); any card `"composer"` theater replaces a writing pack's composer theater (`on: false` clears the slot).
- `trigger`: `"turn"` (default) or `"demand"` (manual). `on` defaults to `true`. `judge` (automatic theaters only) lets `DecisionModel` skip irrelevant turns after `when` holds.
- **`inputPhase`:**
  - `"scene"` (default): runs beside `record` on settled prose alone (no state read). Writing-pack theaters are always `"scene"`.
  - `"postState"`: waits until `record` finishes and reads visible settled state. **Required** whenever a theater declares `when`, uses `x-catalog` in `schema`, or interpolates state/derived/meta/lore placeholders in `text` (`bad-theater` error otherwise).

### `catalogs` & `media`

- **`catalogs`**: `[{ id, kind?, baseUrl?, items: [{ id, label?, when?, focus?, aspect?, variants? }] }]`. `kind`: `"image" | "audio" | "video" | "font"`; `focus: [x, y]` (`0..1`); `aspect: "W / H"` (`0.25..4`). `item.when` filters what models may pick on a turn; stored values validate against the full catalog. Bundled files verify magic bytes (`webp png jpg gif avif · mp3 ogg opus m4a wav flac · mp4 webm · woff2 woff ttf otf`; no SVG). External assets require `https://` `baseUrl`.
- **`media`**: `{ illustrations?: [{ theater }], portraits?: [{ id?, label?, catalog }], gallery?: string[], bgm?: { theater } }`. Illustration theaters emit `[{ afterParagraph, id }]`; `bgm` exposes a resolved track in `snapshot.media.bgm` for custom views (no built-in audio player).

---

## 7. `Cond`, `guard`, `lexicon`, `heading`, `storybook` & `pipeline`

- **`Cond`:** `{ path, is }`, `{ path, op: "lt" | "lte" | "gt" | "gte", value }`, `{ path, band: string | string[] }`, `{ all: Cond[] }`, `{ any: Cond[] }`, `{ not: Cond }`, `{ event: string }`. Paths read state (`/a/b` or `a.b`), `derived.<key>`, `meta.<path>.<prop>`, or `lore.<id>.since | shown | floor`.
- **`heading`:** state path pointing to a string, number, or enum whose value titles each turn.
- **`guard` & `lexicon` (`polish`):** prose shorter than 200 characters skips `polish` (`lexicon`, cross-turn `echo`, and pack `polish.judges`), while `guard` runs independently whenever a `DecisionModel` is bound. `lexicon` entries (`{ id, label?, pattern, tag?, max?, enabled? }`) take a JS RegExp body without `/.../`, scanned outside dialogue (`tag`: `"cliche" | "filler" | "density" | "tone"`).
- **`storybook`:** `{ knots: [{ id, kind: "start" | "beat" | "end", title, brief, when?, pipeline?, diverts?: [{ to, when?, cue? }] }] }`.
  - Validated by `storybook-graph`: ≥ 2 knots, ≥ 1 `start` and ≥ 1 `end`, unique IDs, valid targets, every knot reachable from `start`, every non-`end` knot able to reach an `end`.
  - A knot is entered only through a divert (`start` knots begin active) and stays active until one of its own diverts fires. Pure `when` diverts settle to fixpoint in 0ms; `cue` diverts evaluate post-turn via `DecisionModel`. An `{ event }` holds only on the turn that emits it. A knot's own `when` only filters whether its `brief` enters `<storybook>`, never whether the knot is active.
- **`pipeline`** (card, knots, command): `{ lookup?, narrate?, polish?, record?, theater?, offstage?, dream? }`, each a boolean (`true` opens, `false` closes, omitted inherits).
  - **Precedence:** `command.stages → active knots' pipeline → card.pipeline → defaults`. Two active knots declaring opposite switches for the same stage refuse the turn (`knot-pipeline-conflict`).
  - **Two-phase plan freeze:** resolved once per turn _after_ `logic.act` and pure `when` diverts settle, so entering a knot with `narrate: true` narrates on that same turn.
  - **`narrate: false`:** closes the prose stage (`proseStatus: "omitted"`, zero narrator calls). If the story must still advance while `narrate: false`, provide a reachable structured `action` source (such as a custom view calling `tavern.advance({ action })` or `tavern.act`); plain chat input never turns into an `action`.
  - `offstage: false` closes motifs, `cue` probes, and `dream` together; `dream: false` closes only background note consolidation.

---

## 8. Static Lint Rules (`card check`)

Every diagnostic reports `{ rule, level, path, message, hint? }` (inspect machine-readable output with `tavern card check <file> --json`).

- **Schema & state:** `schema`, `state-schema`, `state-path`, `state-type`, `state-band`, `state-patch`, `reserved-path`, `bad-band`, `dead-field`, `band-gap`, `orphan-event`, `logic-owned-unwritten`, `logic-owned-uncreatable`, `logic-owned-in-list`.
- **Text, macros & structure:** `broken-text`, `bad-identifier`, `empty-text`, `empty-greeting`, `duplicate-id`, `empty-persona`, `reserved-name`, `unfilled-name`, `unnamed-persona`, `unsupported-macro`, `field-in-prose`, `inline-theater`, `lexicon-pattern`.
- **Lore & conditions:** `unreachable-layer`, `bad-section`, `missing-condition`, `unwired-condition`.
- **Theaters, views & media:** `bad-theater`, `composer-slot`, `bad-view`, `duplicate-consumed-theater`, `unknown-view-api`, `unknown-catalog`, `duplicate-catalog-item`, `unknown-theater`, `bad-media-theater`, `duplicate-media-binding`, `bad-media-slot`, `duplicate-media-slot`, `media-kind-mismatch`, `bad-media-url`, `bad-media-variant`, `media-focus`, `media-aspect`.
- **Storybook:** `storybook-graph`, `knot-pipeline-conflict`.
- **Semantic advisories (warnings only; safe to leave when intentional):**
  - `lore-judge-not-question`: an on-demand entry's `judge` does not read as a yes/no relevance question.
  - `lore-summary-risk`: an entry's `summary` describes trigger mechanics or repeats its title instead of its subject.
  - `state-prompt-baseline`: a short `x-prompt` does not state what keeps the current value unchanged.
