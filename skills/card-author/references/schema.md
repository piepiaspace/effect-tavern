# Card Schema & Placement Reference

Source of truth: `packages/runtime/src/card.ts`, `state.ts`, `state-check.ts`, `theater.ts`, `fragment.ts`, `cond.ts`, `lore.ts`, `context.ts`, `derived.ts`, `media.ts`, `frontend/schema.ts`, `lint.ts`.

## Stage Visibility Matrix

| Card Field                                                       | Stages That Read It                                                                                                                                                      |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `persona`, fixed head entries (`activation: always`, `at: head`) | Shared `<standing_context>` cached prefix across all LLM stages. Independent `DecisionModel` reads `<world>` (effective `persona` + card-owned fixed head entries only). |
| Fixed tail entries (`activation: always`, `at: tail`)            | `narrate` tail only (must be unsectioned and model-readable).                                                                                                            |
| `fiction`                                                        | `narrate` only                                                                                                                                                           |
| `lore` (`layers`, `sections`)                                    | `lookup` (catalog/search/read), `gate` (offers), `narrate` (delivered text)                                                                                              |
| `state` (schema, `x-prompt`)                                     | `record` (writes a partial draft; the host merges, normalizes, validates and stores a JsonPatch); visible fields reach `narrate` as state; `Cond`, views                 |
| `logic`                                                          | Host only: `normalize` on every record write, `derive` on every fold (`derived.<key>` in `Cond`, interpolation and views); never sent to any model                       |
| `theaters` + `catalogs`                                          | One `record`-stage call per theater after the prose                                                                                                                      |
| `guard`                                                          | Post-prose paragraph review with a decision model                                                                                                                        |
| `lexicon`                                                        | `polish` only (rewrites matched sentences outside dialogue)                                                                                                              |
| `greetings`                                                      | Node `0` (`patches`/`events` open the state; `note` triggers dynamic narration)                                                                                          |
| `passages`                                                       | Post-`record` transition child node (first-match `when`; `patches`/`events`, optional `boundary`, optional `end`)                                                        |
| `media` + `views`                                                | Host validation & client rendering only: media in the reader, views in sandboxed frames (never sent to any model)                                                        |
| `storybook`                                                      | Active knots projected into `narrate` Zone 4 `<storybook>` (0ms, zero spoilers); outgoing `diverts` evaluated post-`record` (`when` in 0ms, `cue` via `DecisionModel`)   |
| `pipeline` (card, knots)                                         | Which stages a turn runs, resolved once after `logic.act` and pure diverts; a closed stage makes no model call                                                           |
| `title`, `summary`, `version`, `source`                          | Card page metadata only (never sent to any model)                                                                                                                        |

---

## Field-by-Field Placement

### 1. Persona, Standing Entries & Writing Packs

- Use `persona: { name?, text? }` for the default player identity. Set `hasPlayerCharacter: false` on ensemble/novel cards whose inputs direct the narrator.
- **Unified `Entry` shape** (shared by card `lore` and writing-pack `entries`): `{ id, title?, summary?, judge?, text (or layers[] on card lore), sections?: [{ id, title?, text }], access?, activation?, residency?, at?, enabled? }`.
  - `judge` (model-readable on_demand only): one line the decision model reads to surface the entry; never matched literally or shown in the catalog.
  - Fixed head entries (`activation: "always"`, default `at: "head"`, `access.model !== false`) assemble their body into the shared `<standing_context>` prefix; any `sections` they declare remain available to `lookup`.
  - Fixed tail entries (`activation: "always"`, `at: "tail"`, unsectioned, `access.model !== false`) appear in `narrate` tail only.
  - Compound entries (`sections`, ceiling 8, unique `#`-free IDs) unlock their `#section` children (`card:<entry>#<sec>` / `pack:<pack>/<entry>#<sec>`) for `lookup` once the parent entry is readable or pinned.
- **Writing packs (`Layer`, `.pack.json` / `.yaml`):** Each story selects at most one pack. Pack entries may declare a bounded palette `tag` (`perspective` ≤ 4, `echo` ≤ 2, `agency` ≤ 2, `length` ≤ 3; at most 1 enabled entry per tag). Validate offline with `tavern pack check <file>`.

### 2. `fiction`: Characters, Cast & State Bands

- Array of `Fragment`: `{ id, label?, text?, role?, enabled?, when?, at? }`.
- `label` names the module on the Card Page without exposing `text`.
- `when` turns a fragment into a state-gated **band**.
- `at` places the fragment at `head` (the default shared prefix) or `tail` (the end of the narrator request only).

### 3. `greetings` & `passages`

- **`greetings`**: `[{ text?, note?, patches?, events? }]` (at least `text` or `note`; `empty-greeting` lint).
  - `patches`: RFC 6902 ops opening node `0` over `state.initial` (a route, a later date, a tenser town); `events` reach turn 1's `gate`. A record rerun on the node never touches them.
  - Static opening: `text` alone commits verbatim at zero token cost.
  - Dynamic opening: `note` (or the player's `--note` / `x-start` fields) runs `narrate` over the opened state.
- **`passages`**: `[{ when: Cond, text?, note?, patches?, events?, boundary?: boolean, end?: boolean }]`.
  - Evaluated first-match-wins, non-reentrantly, after a player turn's `record` commits.
  - Patches set values; they never compute. A counter is an append (`{ op: add, path: /days/-, value: … }`) that `logic.derive` counts.
  - `boundary: true` starts a new transcript window (a chapter break): narrator history and `window`-resident lore restart while state and lore floors keep folding over the whole path.
  - `end: true` ends the story at the passage's node (`over: "passage"`): no turn follows it.

### 4. `state`, `logic` & `over`

- **`state`**: `{ schema, initial }` — one JSON Schema (draft 2020-12) tree for the whole story, any depth: integers with bounds, enums, booleans, strings, nested objects, arrays, dictionaries (`additionalProperties`). Declared objects are closed. `initial` must validate.
- **`x-*` annotations** (any node):
  - `x-label` shown name (default: the path as written, `scene.place`); `x-group` status-panel section; `x-hidden: true` is visibility alone: never shown to the player or the narrator (no status row, no `<turn_state>`), still folded, readable by `Cond`, views and `card.logic`, and read and written by `record` like any field (a route switch the prose decides); a hidden field `record` must not touch carries `x-authority: logic` too; `x-start: true` settable by the player when a story opens (never with `x-hidden`).
  - `x-bands: [{ id, min, label }]` on a number: stages exposed as `meta.<path>.band` / `bandLabel` and `{ path, band }` Conds; `x-view: gauge | scale` overrides the meter.
  - `x-prompt`: the one line `record` judges this subtree by. Name observable deeds and the change each makes (`冷淡不变；触动加 4；防线大开加 8，并记事件 warmth:close`), and the events it should emit.
  - `x-fold: append` on an array: a record draft's items are appended (a chronicle, a roster of new names); without it a draft array replaces the whole array.
  - `x-catalog: <id>` on a string: its value is a catalog item id (record narrows the choice to open items).
  - `x-authority: logic`: who writes, apart from who sees (`x-hidden`): mechanism data only `card.logic` writes (its `act`, and the `normalize` it runs after record). Where the mark sits is how far it reaches. On a container (a nullable object, a list, a map, a union or one union branch) `card.logic` alone creates, replaces and removes it, with all under it. On a field inside a container no one marked, the container stays record's and the player's: they create it, rewrite it, set it to `null`, switch its branch, add and remove its items and keys; the owned field comes and goes with it, and while it lives its value is `card.logic`'s. Nobody else supplies that value or needs to: a container record or the player bring into being gives the field its schema `default` (none, it stays absent until `normalize` gives one), and a container they rewrite whole keeps the field's value. A value they do write that differs is refused, the message naming the field; restating the value stands. So a `required` owned field in a container others can create needs a `default`, or a mark on the container: the lint errors otherwise. A list's items have no identity: record's draft and Code Mode's whole state edit items in place and append (item i keeps its owned values, a new item takes the defaults), and one that shortens or reorders such a list is refused, as it cannot say which item went; a player's own add or remove moves an item with its values. Key entries by id in a map (`additionalProperties`) when record must remove one; the lint warns on an owned field in a list's items. Record reads owned fields in its prompt and is never offered them to write. Mark every field a view's `tavern.act` or `tavern.advance({ action })` moves (a deck, a cooldown, dice results): an act runs once and is never replayed, so a field it owns has no other writer.
- **Fields** (what the marks above attach to, what `card check` lists and `meta` keys): every leaf of the tree, through a nullable object and every union branch (`boss.hp`, `gear.arrows`); a list's items and a map's values stand under `*` (`party.*.hp`, `trust.*`; an item takes its list's `x-label` when it has none). A field takes the `x-group` and `x-hidden` of the objects it lies under. The status panel shows the branch the state is in, a list or a map whole.
- **`meta.<path>`** (read-only, `Cond` and views): `label`, `min?`, `max?`, `ratio?` (`0..1` when both bounds exist), `band?`, `bandLabel?`; a field under `*` at each item or key the state holds (`meta.party.0.hp.band`, `meta.trust.李母.band`).
- **UI meter (`drawn`)**: enum → `steps`; bounded integer → `scale` when `min < 0` or bands/`fiction` cut ≥ 2 thresholds, else `gauge`; anything else → `value`.
- **`logic`** (optional, Tier 2 pure JS, no I/O, CPU-capped): `export function normalize(next, prev)` runs on every record write before validation (clamps, invariants, conserved sums, keeping a passage-owned field untouched); `export function derive(state)` returns a JSON object read as `derived.<key>`. A rule the model must never break is code here, not words in an `x-prompt`.
- **Settlement order on a node**: `pre (greeting/passage patches, or the turn's action) → record → amendments (each later act and player edit, in order)`. A player's edit (`setField`) is never refused because of later branches; only a change to what `card.logic` owns refuses it. It is kept as written (a whole replace stays whole, an added or removed item stays an array op) and completed again wherever it folds, so a value `card.logic` writes later on an earlier node stands under it. Rerunning record replaces its writes alone: an act or edit made after it still applies over the new ones.
- **`over`**: `Cond` for code-decided story termination.

### 5. `lore`: Progressive Layers, Sections & `ContextPolicy`

- `{ id, layers: string[], sections?: [{ id, text }], unlock, offer?, access?, activation?, residency? }`.
- Give entries and sections an explicit `title`. Use an optional entry `summary` to describe when lookup should read it.
- **`unlock` (monotone floor):** Single `Cond` or array of `Cond` (one per layer). `{ all: [] }` = always unlocked; `{ any: [] }` = never unlocked.
- **`offer` (turn window):** `Cond` over state, events, and `lore.<id>.since | shown`. Opens `current + 1` for this turn.
- **`sections`:** Horizontal appendices (`card:<entry>#<section>`, max 8, unique IDs without `#`, `bad-section`). Available to `lookup` whenever the parent entry is visible.
- **`ContextPolicy`** (omit unless overriding): `access: { model: true, player: false }`, `activation: "on_demand" | "always"`, `residency: "window" | "permanent" | "turn"`.

### 6. `theaters` & `catalogs`

- **`theaters`**: `{ id, label?, text, schema?, when?, on?, trigger?, surface?, judge? }` — reader-facing companion outputs (inner voice, a radio, forum replies, move suggestions). They never write state.
  - `schema`: a JSON Schema fragment for the value (default `{ type: string }`); `x-catalog` strings pick images or tracks; `x-label` names a property in the reader.
  - `surface: composer` offers the value (an array of strings) above the input box; default `theater` draws it under the prose. `trigger: demand` waits for the player; `on` defaults to `true`; `judge` (automatic theaters only) is one line the decision model reads after `when` holds — a clear no skips that turn's call.
- **`catalogs`**: `[{ id, kind?, baseUrl?, items: [{ id, label?, when?, focus?, aspect?, variants? }] }]`.
  - `kind`: `image`, `audio`, `video` or `font`. `focus: [x, y]` (`0..1`), `aspect: "W / H"` (`0.25..4`).
  - Referenced by `x-catalog` strings in `state` or a theater `schema`. `item.when` restricts what record may pick; stored values validate against the full catalog.
  - `baseUrl`: absent or a relative directory (`portraits/ferryman`) means the files ship with the card — keep the card in a folder beside them, or a `.zip` (`tavern card bundle`). Allowed files: webp png jpg gif avif · mp3 ogg opus m4a wav flac · mp4 webm · woff2 woff ttf otf (no SVG); each is checked by its bytes on install. An `https://` `baseUrl` points at files hosted elsewhere.

### 7. `media` & `views`

- **`media`**: `{ illustrations?: [{ theater }], portraits?: [{ id?, label?, catalog }], gallery?: string[], bgm?: { theater } }`. An illustration theater's value is `[{ afterParagraph, id }]` with `id` an `x-catalog` string. Bound catalogs take a bundled or `https://` `baseUrl` and relative `variants`. `bgm` is a runtime contract only (no client audio player yet).
- **`views` (`ViewSpec`)**: `[{ id, label?, surface?: "inline" | "dock" | "stream" | "stage", dock?: "side" | "top" | "bottom", frame?: { height?, width?, aspect?, weight? }, residency?: "latest" | "past" | "turn", chrome?: "default" | "minimal", mountOnEmpty?: boolean, history?: number | "all", when?: Cond, consumes?: ProductId[], html, css?, script? }]`. `frame` is the view's declared box: `height` or `aspect` on `inline`, `width` and `weight` on a side dock, `height` and `weight` on a top/bottom dock, nothing on `stream` or `stage`. `residency` is an inline view's, `chrome` a stage's, `mountOnEmpty` (whether it mounts on a story with no turn yet) a dock's, a stream's or a stage's; a field on a surface that does not read it is an error at its path. At most one `stream` and one `stage` a card. Full reference in [views.md](views.md).

### 8. `Cond`, `names`, `guard`, `lexicon`, `heading`, `memory`, `storybook` & `pipeline`

- **`Cond`:** `{ path, is }`, `{ path, op: "lt" | "lte" | "gt" | "gte", value }`, `{ path, band: string | string[] }`, `{ all: Cond[] }`, `{ any: Cond[] }`, `{ not: Cond }`, `{ event: string }`.
  - Paths: a JSON Pointer or dot path into state (`/scene/place`, `scene.place`, `bond`), `derived.<key>`, `meta.<path>.<prop>`, `lore.<id>.since | shown | floor`.
  - Reserved top-level state keys: `state`, `derived`, `lore`, `meta`.
- **`names`:** `{ user?, char?, [key]: string }` single-pass `{{key}}` expansion (`unfilled-name` warn, `unsupported-macro` error).
- **`guard`:** Story constraints for optional post-prose paragraph review with a decision model.
- **`lexicon`:** `[{ id, label?, pattern, tag?, max?, enabled? }]`
  - `label`: optional human-readable rule name shown in UI (falls back to `pattern`).
  - `pattern`: standard JS RegExp body without leading/trailing `/`, compiled with `g` (e.g. `深吸了?一口气`, `嘴角.{0,12}?(勾起|挂着)`, `(仿佛|宛如|犹如)`). Scanned per non-dialogue segment inside each sentence so `.` never crosses newlines, sentence bounds, or dialogue quotes while inline short `“…”` scare-quotes stay visible.
  - `tag`: closed rewrite strategy `"cliche" | "filler" | "density" | "tone"` (default `"cliche"`, or `"density"` when `max > 0`). Pack rules override card rules with the same trimmed `pattern` (including `enabled: false`).
  - `max`: per-1,000-chars density cap, used only with `tag: "density"` (positive number, e.g. `1.5`, `2`).
- **Writing pack `polish` (pack `Layer` only):** `{ echo?: boolean, judges?: [{ id, label, judge, scope?: "tail" | "paragraph", enabled? }] }`.
  - `echo`: cross-turn repetition detector over the last 5 turns (default `true`; set `echo: false` to disable). Automatically whitelists `names` and standing/lore titles.
  - `judges`: optional semantic checks run via `BoundDecision` (silent no-op when unconfigured or blocked). `scope: "tail"` inspects only the last 2 paragraphs; `scope: "paragraph"` (default) pinpoints offending paragraphs (chunked to at most 12 blocks). Supports `{{name}}` expansion.
- **`heading`:** a state path (`scene.place`) whose value titles each turn.
- **`storybook`:** `{ knots: [{ id, kind: "start" | "beat" | "end", title, brief, when?, pipeline?, diverts?: [{ to, when?, cue? }] }] }`. Optional external plot graph imported as `.storybook.json` (or authored in card YAML). Static `storybook-graph` checks require ≥2 knots, ≥1 `start` and ≥1 `end`, unique IDs, valid divert targets, every knot reachable from `start`, and every non-`end` knot able to reach an `end`. Only active knots whose optional `when` holds enter `narrate` Zone 4 `<storybook>`; pure `when` diverts fire in 0ms post-`record`, and semantic `cue` diverts evaluate backward via `DecisionModel` (staying put if absent/blocked/uncertain).
- **`pipeline`** (card, and each storybook knot): `{ lookup?, narrate?, polish?, record?, theater?, offstage?, dream? }`, booleans; an unset stage follows the layer below. A turn resolves its plan once, after the player's action has run through `logic.act` and the pure `when` diverts have settled, so the knots it lands in decide that same turn: an explore knot with `narrate: false` and a boss knot with `narrate: true` write the boss scene in the turn that steps onto its tile. Layers, highest first: the turn's own command, the active knots, the card, then everything on; the player's policy for the story clamps the result from outside (a stage it closes never runs, one it forces on runs where it can). Active knots that set one stage to opposite values refuse the turn before anything is written; keep knots that can be active together in agreement. `narrate: false` lands the turn as a node without prose (no model call; it still applies the action, can be rolled back and can divert). `record` and `theater` need an established scene (prose, or facts the command supplies) and do nothing without one. `polish` never touches the player's own words. `offstage: false` closes motifs, the handoff, `cue` probes and dreaming together; `dream: false` closes only the background dream that keeps the branch's notes (on by default; the window's prose handoff runs either way). Close `dream` only where the card's own state already carries everything a long story needs. The client receives the plan, with the layer that decided each stage, at the start of every turn.

---

## Static Checks (`card check`)

Schema decode + `packages/runtime/src/lint.ts` / `state-check.ts`. The decode is strict: a key the schema does not name is a `schema` error at its path (`views[0].height`: a `height` beside `frame` instead of in it, a misspelt key, a field that was removed), never dropped. Every JSON Pointer in a `Cond`, a greeting or passage patch, and `heading` is checked against the state schema (`state-path`, `state-type`, `state-band`, `state-patch`, `state-schema`); the others are `duplicate-id`, `empty-greeting`, `empty-passage`, `empty-theater`, `empty-text`, `unfilled-name`, `view`, `media`, `lore`, `lexicon`, `theater`, `storybook-graph`. `card check --json` lists each with its path.
