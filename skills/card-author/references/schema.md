# Card Schema & Placement Reference

Source of truth: `packages/runtime/src/{card,state,state-check,state-authority,plan,storybook,polish,theater,fragment,cond,lore,context,derived,media,lint}.ts`, `packages/runtime/src/frontend/schema.ts`.

## Stage Visibility Matrix

| Card Field                                                       | Stages That Read It                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `persona`, fixed head entries (`activation: always`, `at: head`) | Shared `<standing_context>` cached prefix across all LLM stages. The lookup decision receives the current `<scene>` and `<input>` with its candidate subjects.                                                                                              |
| Fixed tail entries (`activation: always`, `at: tail`)            | `narrate` tail only (unsectioned, model-readable).                                                                                                                                                                                                          |
| `fiction`                                                        | `narrate` only                                                                                                                                                                                                                                              |
| `lore` (`layers`, `sections`)                                    | `lookup` (catalog/search/read), `gate` (offers), `narrate` (delivered text)                                                                                                                                                                                 |
| `state` (schema, `x-prompt`)                                     | `record` (writes partial draft over free fields; host merges, runs `logic.normalize`, validates, stores JsonPatch); visible fields reach `narrate` in `<turn_state>`; `Cond`, views                                                                         |
| `logic`                                                          | Host only (never sent to any model): `normalize` on record/act patches (never on a player's own edit), `derive` on every fold (`derived.<key>`), `act(state, action, { random })` on `advance({ action })` / `act` / `previewAct` (`narrative` → `narrate`) |
| `theaters` + `catalogs`                                          | One `record`-stage call per active theater, beside `record` or after it (`inputPhase`)                                                                                                                                                                      |
| `guard` (required, `[]` for none)                                | Post-prose paragraph constraint review via `DecisionModel` (independent of `polish` length floor)                                                                                                                                                           |
| `lexicon`                                                        | `polish` only (rewrites matched non-dialogue sentences when prose ≥ 200 chars)                                                                                                                                                                              |
| `greetings`                                                      | Node `0` (`patches`/`events` open state; `note` triggers dynamic opening narration)                                                                                                                                                                         |
| `passages`                                                       | Post-`record` transition child node (first-match `when`; `patches`/`events`, optional `boundary`, optional `end`)                                                                                                                                           |
| `media` + `views`                                                | Host validation & client rendering only (media in reader, views in sandboxed iframes; never sent to any model)                                                                                                                                              |
| `storybook`                                                      | Active knots projected into `narrate` Zone 4 `<storybook>` (0ms, zero spoilers); outgoing `diverts` evaluated post-`record` (`when` in 0ms, `cue` via `DecisionModel`)                                                                                      |
| `pipeline` (card, knots)                                         | Stage switches resolved once after `logic.act` and pure `when` diverts settle; closed stages make zero model calls                                                                                                                                          |
| `title`, `summary`, `version`, `source`                          | Card page metadata only (never sent to any model)                                                                                                                                                                                                           |

---

## Field-by-Field Placement

Every card declares `id`, `fiction`, `greetings`, `lore` and `guard`; a list it does not use is `[]`. Every other field may be left out.

### 1. Persona, Standing Entries & Writing Packs

- Omit `persona` to let the player’s default persona apply. A card’s `persona: { name?, text? }` takes precedence over that default. The player can replace or clear the entire identity. Names and profiles never carry over between personas.
- A nameless swordsman can have just `persona.text`. If the card uses `{{user}}`, this identity leaves it unbound while active (`unnamed-persona`, one warning per card).
- **Unified `Entry` shape** (shared by card `lore` and writing-pack `entries`): `{ id, title?, summary?, judge?, text (or layers[] on card lore), sections?: [{ id, title?, text }], access?, activation?, residency?, at?, enabled? }`.
  - `judge` (model-readable `on_demand` only): one direct yes/no question with a concrete, observable boundary. It replaces the default relevance question and is evaluated with the entry title and summary as context. The criterion is shown in the lookup catalog and agent search results. Prefer an affirmative question such as `Does the current exchange rely on a provincial tax record?` Avoid vague wording such as `Is this lore relevant?` and trigger instructions such as `Recall this when the player asks about taxes.`
  - `summary` describes the entry's identity, contents, or scope in the lookup catalog. It is supplied with the title as subject context before the body is read, and does not determine when the entry is relevant. Write a subject description such as `Provincial tax offices, exemptions, and levy records.` Avoid trigger phrasing such as `When the player asks about taxes, recall this entry.` If neither `summary` nor `judge` is supplied, lookup may use a short body excerpt as private fallback subject context.
  - `unlock` is deterministic access control. A locked entry is excluded regardless of its summary or a model's relevance judgment. Use it for state-dependent availability, while `judge` answers semantic relevance.
  - Fixed head entries (`activation: "always"`, default `at: "head"`, `access.model !== false`) assemble their body into `<standing_context>`; any `sections` remain available to `lookup`.
  - Fixed tail entries (`activation: "always"`, `at: "tail"`, unsectioned, `access.model !== false`) enter `narrate` tail only.
  - Compound entries (`sections`, ceiling 8, unique `#`-free IDs) expose `#section` children (`card:<entry>#<sec>` / `pack:<pack>/<entry>#<sec>`) to `lookup` once the parent entry is readable or pinned. A child under a nonresident parent with a `judge` can be selected only when the parent's question also holds. When the parent is already resident, its sections are evaluated independently.
- **Writing packs (`Layer`, `.pack.json` / `.yaml`):** Each story selects at most one pack. Pack entries may declare a bounded palette `tag` (`perspective` ≤ 4, `echo` ≤ 2, `agency` ≤ 2, `length` ≤ 3; at most 1 enabled entry per tag). Validate with `tavern pack check <file>`.

### 2. `fiction`: Characters, Cast & State Bands

- Array of `Fragment`: `{ id, label?, text?, role?, enabled?, when?, condition?, group?, at? }`.
- `label` names the module on the Card Page without exposing `text`.
- `when` turns a fragment into a state-gated **band**.
- `condition` (fragments and `lore` entries) says in one plain sentence when the entry is meant to apply. The workshop shows and edits it instead of the `Cond`; the runtime never reads it and no model in play sees it. **Every `when`, `unlock` or `offer` you write or change on an entry takes its `condition` in the same edit.** A wired gate without one lints `missing-condition`.
  - Say what the gate checks in the story's own terms, in the author's language: `Once the evening tide covers the sandbar`, never `tide >= 2` or `when relevant`.
  - On layered lore, say what opens each layer: `Known from the start; the old weir comes up once the tide is over the bar`.
  - An author's unwired wish is a `condition` over `when: { any: [] }` (fiction) or `unlock: { any: [] }` (lore): it stays out of play and lints `unwired-condition`. Wire it by replacing that gate, declaring any `state` it needs. Keep the author's sentence.
  - When `condition` and the gate disagree, a sentence the author wrote is the intent: fix the gate. One you wrote for the old gate is stale: rewrite it with the gate.
- `group` names the family an entry is shown under in the workshop (`Li's attitude`). Set one shared name whenever two or more gated entries split or share one state dimension (the bands of one field, the hours of one clock), so the workshop folds them together. It changes neither order nor gating.
- `at` places the fragment at `head` (default shared prefix) or `tail` (end of `narrate` request only).

### 3. `greetings` & `passages`

- **`greetings`**: `[{ title?, text?, note?, patches?, events? }]` (requires `text` or `note`; `empty-greeting` lint).
  - `title`: the opening's one-line name in the picker (`Night one · Snowbound`), never sent. Give one when a card has several openings.
  - `patches`: RFC 6902 ops opening node `0` over `state.initial`; `events` reach turn 1's `gate`. Record reruns never overwrite them.
  - Static opening: `text` alone commits verbatim at zero token cost.
  - Dynamic opening: `note` (or player `--note` / `x-start` fields) runs `narrate` over the opened state.
- **`passages`**: `[{ when: Cond, text?, note?, patches?, events?, boundary?: boolean, end?: boolean }]`.
  - Evaluated first-match-wins, non-reentrantly, after a player turn's `record` commits.
  - Patches assign values rather than computing counters: append an entry (`{ op: add, path: /days/-, value: … }`) and count it in `logic.derive`.
  - `boundary: true` starts a new transcript epoch (see boundary reset rules under `pipeline` in §8).
  - `end: true` terminates the story at the passage node (`over: "passage"`).

### 4. `state`, `logic` & `over`

- **`state`**: `{ schema, initial }` — one JSON Schema (draft 2020-12) tree for the whole story: bounded integers, enums, booleans, strings, closed objects, arrays, and maps (`additionalProperties`). `initial` must validate against `schema`.
- **`x-*` annotations** (any schema node):
  - `x-label`: display name (defaults to dotted path `scene.place`); `x-group`: status-panel section; `x-start: true`: player-editable on story open (incompatible with `x-hidden`).
  - `x-bands: [{ id, min, label }]` on a number: exposes `meta.<path>.band` / `bandLabel` and `{ path, band }` `Cond`s; `x-view: gauge | scale` overrides the default meter.
  - `x-prompt`: one-line rubric `record` judges a free subtree by. Name concrete observable deeds, their deltas, the unchanged baseline, and any events emitted.
  - `x-fold: append` on an array: appends `record` draft items instead of replacing the whole array.
  - `x-catalog: <id>` on a string: constrains `record` to open item IDs from `<id>`.
  - **Visibility (`x-hidden: true`) vs. write ownership (`x-authority: logic`)**:
    - `x-hidden: true` controls **who sees**: omitted from the status panel and `<turn_state>`, yet folded normally, readable by `Cond`, `logic`, and `views`, and still judged/written by `record`.
    - `x-authority: logic` controls **who writes**: owned exclusively by `card.logic` (`act` and `normalize`); `record` reads the current value for context, is never offered the field to write, and player `setField` edits that alter it are refused. Mark every field moved by `tavern.act` or `tavern.advance({ action })`.
    - **Three-way pattern:** visible mechanism state (tide step, coin pouch, dice) → `x-authority: logic`; hidden prose-judged plot switch (clue noticed, unspoken route) → `x-hidden: true`; hidden mechanism truth neither shown nor judged by `record` → both. For nested/nullable/list/map containers, see [Appendix: Container Rules for `x-authority: logic`](#appendix-container-rules-for-x-authority-logic).
- **Field paths, `meta.<path>` & UI meters**:
  - Leaves address through nullable objects and union branches (`boss.hp`), and through `*` across lists and maps (`party.*.hp`, `trust.*`), inheriting enclosing `x-group` and `x-hidden`.
  - `meta.<path>` (read-only in `Cond` and `views`): `{ label, min?, max?, ratio?, band?, bandLabel? }` (`meta.party.0.hp.band`).
  - Default UI meter: enum → `steps`; bounded integer → `scale` (when `min < 0` or ≥ 2 cuts) else `gauge`; everything else → `value`.
- **`logic`** (optional, Tier 2 pure QuickJS sandbox, no I/O, CPU-capped):
  - `export function normalize(next, prev)`: runs on every `record` and `act` patch before schema validation (clamps, conserved sums, cross-field invariants). Express hard invariants here rather than in `x-prompt`. A player's own edit (`setField`, `world.patch`) is not normalized: it is checked against the schema as given, so a value outside it is refused, not clamped.
  - `export function derive(state)`: returns a plain JSON object exposed at `derived.<key>` in `Cond`, interpolation, and `views`.
  - `export function act(state, action, { random })`: deterministic transition for `action: { type, payload? }`, where `random()` draws seeded floats in `[0, 1)`. Returns `{ state, events?, narrative? }`:
    - `state`: next state tree (normalized and baked into a stored JsonPatch; never recomputed on replay).
    - `events`: optional `string[]` signals read by `Cond`, `lore` `offer`, `passages`, and `storybook` `diverts`.
    - `narrative`: optional `string | string[]` — the **only** mechanism output folded into `<world_interlude>` for `narrate` when conversation runs; omitting `narrative` on routine/quiet steps costs zero narrator tokens.
  - **Three ways to invoke `act`:**
    - `advance({ action })` (or scenario `action:`): lands a new rollbackable turn node; `act` runs _before_ pure `when` diverts and stage plan freeze.
    - `act(type, payload)` (or scenario `act:`): amends the current head node in place (`amendments`).
    - `previewAct(type, payload)`: pure dry-run under the next deterministic seed; writes nothing.
- **Settlement order on a node**: `pre (greeting/passage patches, or turn action) → record → amendments (in-place acts and player setField edits, in order)`. Rerunning `record` replaces only the `record` slice while preserving subsequent acts and player edits.
- **`over`**: `Cond` for deterministic story termination (`over: "rule"`).

### 5. `lore`: Progressive Layers, Sections & `ContextPolicy`

- `{ id, title?, summary?, judge?, layers: string[], sections?: [{ id, title?, text }], unlock, offer?, condition?, group?, access?, activation?, residency? }`.
- Give entries and sections explicit titles. An entry's `summary` describes its subject in the lookup catalog. For example, `summary: "Records of provincial taxes, including northern exemptions."` can identify a broad entry, while `judge: "Is the current exchange asking about or relying on a provincial tax record?"` can define when it matters. Both fields are optional when their runtime roles are not needed.
- **`unlock` (monotone access floor):** single `Cond` (layer 1) or `Cond[]` (one per layer). `{ all: [] }` = always unlocked; `{ any: [] }` = never unlocked. This deterministic gate decides what can be read and is independent of the semantic `judge` question.
- **`offer` (turn window):** `Cond` over state, events, and `lore.<id>.since | shown`; opens `current + 1` for that turn.
- **`condition` and `group`** work as on `fiction` (§2). One `condition` covers the entry's `unlock` and `offer` together.
- **`ContextPolicy` defaults:** `access: { model: true, player: false }`, `activation: "on_demand"`, `residency: "window"` (`"window" | "permanent" | "turn"`).

### 6. `theaters` & `catalogs`

**Choosing the mechanism.** Name the thing you want on the page, then take the first row that fits. Each row down costs another call, another role or another setting of the player's.

| You want                                                                       | Use                                                                                                                                                  | When it is written                                                                    |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A fact later turns must agree on                                               | `state`: judged from prose by `record` (`x-prompt`), or moved by `logic` where it must be exact                                                      | `record`, after the prose; `logic.act`, before it                                     |
| Side text the scene alone can give: an unspoken thought, a letter, a broadcast | Theater, `inputPhase: "scene"`                                                                                                                       | Beside `record`, given no state                                                       |
| Side text that must match what this turn changed                               | Theater, `inputPhase: "postState"`                                                                                                                   | After `record`, on the visible state it left                                          |
| A picture or a track the card ships                                            | `catalogs`, picked by a `postState` theater (`x-catalog`) and wired by `media`                                                                       | After `record`; an item's `when` reads this turn's state                              |
| Suggested lines for the player                                                 | Theater, `surface: "composer"`                                                                                                                       | As its `inputPhase` says; there is one place for them                                 |
| A theater whose writer needs a voice, limits or a model of its own             | `agents` with `works.product`, named by the theater's `agentRef`                                                                                     | With its theater, once the player gives the role a model                              |
| New pictures or speech for a turn                                              | Nothing in the card: the player's Illustrator and Voice work on every card. `agents` with `works.media` only when this card needs its own eye or ear | After the turn, in the background, once the player has set the role up and mounted it |

A theater's `text` can already set a tone in three sentences, so a role is worth writing when several outputs share a voice, or when it must not know what the rest of the card knows. A card must play whole with every row below `catalogs` switched off. What a view receives is in [views.md](views.md) §7.

- **`theaters`**: `{ id, label?, text, schema?, when?, on?, trigger?, surface?, inputPhase?, judge?, agentRef? }` — companion outputs that never mutate `state`.
  - `schema`: JSON Schema fragment (default `{ type: "string" }` for `"theater"`, `{ type: "array", items: { type: "string" }, maxItems: 4 }` for `"composer"`; custom `"composer"` schemas must still describe an array of strings); supports `x-catalog` and `x-label`.
  - `surface: "composer"` renders string-array chips above the input box; default `"theater"` renders under the turn's prose. `trigger` defaults to `"turn"` (every turn); `"demand"` waits for manual trigger. `on` defaults to `true`; `false` switches the theater off. `judge` (automatic theaters only) lets `DecisionModel` skip irrelevant turns after `when` holds.
  - `inputPhase` says what it reads and when it is written. `"scene"` (default) runs beside `record` on the settled prose alone: no state document, no state tools. `"postState"` waits until `record` is through (committed, closed, skipped or failed) and reads the visible state it left. A theater with `when`, an `x-catalog` in its `schema` or a state placeholder in its `text` (`{{state.x}}`, `{{/x}}`, `{{derived.x}}`, `{{lore.id.floor}}`, `{{meta.x}}`) must declare `"postState"`, or the card is refused. Leave the others at the default so they land sooner. A writing pack's theaters are always `"scene"`.
  - The place above the input box is one slot. A card with any `surface: "composer"` theater, whatever its id, replaces the pack's; one with `on: false` leaves the slot empty. Of several that are on, the first holds it (`composer-slot`) and the others are never written, except one a view `consumes`.
  - `agentRef` names the role that writes this theater; omitted, Worldkeeper does. Use a companion's local id from `agents` (`archivist`) or a built-in id (`builtin:sweep`). The role must declare a `product` work completing as `json`, or the card is refused.
- **`agents`**: `AgentDefinition[]`, companions this card brings for its theaters or its pictures and sound. Add one only when a theater needs its own standing instructions or its own model (otherwise the theater's `text` is enough), or when scenes should be drawn or voiced in this card's own manner. Each appears in Agent settings, where the player may give it a model, a Hat, effort and additions.
  - `id` is local (no colon, unique in the card) and is known outside it as `card:<card id>:<id>`. It has a model only once the player gives its work one; until then its theaters report that none is set. `works.product.demands` (`{ needs, prefers, cost }`) says what to look for: a model without what `needs` lists is refused.
  - A card grants no library or network authority: `catalog` and `ask` are taken out of every pack, and `external` opens only the tools the player grants this role in Agent settings. `lore`, `history`, `notes` and `state` let a `product` look things up before it answers, in what the turn has made public: lore delivered to the turn or still resident, notes recalled for it, turns since the last `boundary`, and, for a theater with `inputPhase: "postState"`, the state without `x-hidden` or `derived` values. Give each pack `enabled: default` or `optional`; `required` is refused, since the player decides what a card's role may use.
  - `works.media`, beside `product` or instead of it, makes pictures and sound for a settled turn with those tools. Declare it as `completion: { kind: json, exploration: { maxSteps: 6 } }` with a pack holding `{ kind: external }`; its `scene` comes with numbered paragraphs and its `task` says how to hand in what was made, so your words only say what to draw or voice and how. Write no tool, server or address into the card: until the player grants a tool, the work stays silent.
  - Write a role's own words out in full. `names` are not filled in them, so `{{char}}` would reach the model as it is.
  - `prompt.parts` is the order the companion reads its request in. Its `input` slots are `standing` (the setting), `reference` (the state), `scene`, and `task` (the theater's `text`, required); `base` holds words of your own (`text`), as a `literal` does. `{ kind: hat, slot: review.head }` is where the player's Hat goes; without it the companion wears none. Any other slot is refused.

    ```yaml
    agents:
      - id: archivist
        name: Archivist
        description: Writes the harbour office's nightly ledger.
        knowledge: []
        capabilities:
          - {
              id: archive,
              label: Read the archive,
              enabled: default,
              capabilities: [{ kind: lore }, { kind: history }],
            }
        works:
          product:
            prompt:
              parts:
                - {
                    kind: literal,
                    role: system,
                    zone: static,
                    text: "You keep the harbour ledger. Enter only what was witnessed.",
                  }
                - { kind: additions }
                - { kind: input, slot: standing }
                - { kind: hat, slot: review.head }
                - { kind: input, slot: reference }
                - { kind: input, slot: scene }
                - { kind: input, slot: task }
            packs: [archive]
            cadence: oneshot
            budget: {}
            completion: { kind: json, exploration: { maxSteps: 3 } }
            demands: { prefers: [structured], cost: balanced }
    theaters:
      - { id: ledger, text: "Tonight's ledger entry.", agentRef: archivist }
    ```

  - The card says what a role is; the player says whether and with what it works; the host keeps what it made:

    | What is settled                                                                                               | By     | Where                                                                              |
    | ------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------------- |
    | What the role is told and in what order, what it may look up, its limits, what it asks of a model (`demands`) | Card   | `agents` (`AgentDefinition`)                                                       |
    | The model, Hat, effort and additions of each work, and a pack turned off                                      | Player | The role's settings (`works.<work>`, `packs`)                                      |
    | Which outside tools it may call. A grant opens its `external` pack, `optional` or not                         | Player | The role's settings (`externalMcp`)                                                |
    | Whether it makes media by itself                                                                              | Player | `mediaAgents` on the card, or on one story in the card's place; none until mounted |
    | One thing made now: a theater on demand, a turn's media, one item again                                       | Player | `runStage` or `media`, by hand; media needs no mount, and still a model and a tool |
    | What a run's tools stored, and what the turn keeps of it                                                      | Host   | A lease for each run, checked at `commit`; what the turn does not take is deleted  |

- **`catalogs`**: `[{ id, kind?, baseUrl?, items: [{ id, label?, when?, focus?, aspect?, variants? }] }]`.
  - `kind`: `image | audio | video | font`; `focus: [x, y]` (`0..1`); `aspect: "W / H"` (`0.25..4`).
  - `item.when` narrows what `record`/theaters may pick on that turn; stored values validate against the full catalog.
  - Bundled files (`baseUrl` omitted or relative inside a card directory / `.zip` via `tavern card bundle`) verify magic bytes on install: `webp png jpg gif avif · mp3 ogg opus m4a wav flac · mp4 webm · woff2 woff ttf otf` (no SVG). External assets use `https://` `baseUrl`.

### 7. `media` & `views`

- **`media`**: `{ illustrations?: [{ theater }], portraits?: [{ id?, label?, catalog }], gallery?: string[], bgm?: { theater } }`. Illustration theaters emit `[{ afterParagraph, id }]` referencing a catalog; `bgm` resolves into `snapshot.media.bgm` for custom views to play (no built-in host audio player).
- **`views` (`ViewSpec`)**: `[{ id, label?, surface?: "inline" | "dock" | "stream" | "stage", dock?: "side" | "top" | "bottom", frame?: { height?, width?, aspect?, weight? }, residency?: "latest" | "past" | "turn", chrome?: "default" | "minimal", mountOnEmpty?: boolean, history?: number | "all", when?: Cond, consumes?: ProductId[], html, css?, script? }]`. Surface-specific keys (`dock`, `frame`, `residency`, `chrome`, `mountOnEmpty`) error on surfaces that do not read them; at most one `stream` and one `stage` per card. Full protocol in [views.md](views.md).

### 8. `Cond`, `names`, `guard`, `polish` (`lexicon`), `heading`, `storybook` & `pipeline`

- **`Cond`:** `{ path, is }`, `{ path, op: "lt" | "lte" | "gt" | "gte", value }`, `{ path, band: string | string[] }`, `{ all: Cond[] }`, `{ any: Cond[] }`, `{ not: Cond }`, `{ event: string }`. Paths read state (`/scene/place` or `scene.place`), `derived.<key>`, `meta.<path>.<prop>`, or `lore.<id>.since | shown | floor`. Top-level state keys `state`, `derived`, `lore`, `meta` are reserved.
- **`names`** holds the single-pass `{{key}}` macro table (`unfilled-name` warn, `unsupported-macro` error). Reserve `user` for the active persona’s name. Declaring `names.user` raises `reserved-name`. Unbound names, including `{{user}}`, stay literal.
- **`guard` & `polish` (`lexicon` + pack `polish`):**
  - **200-char floor (`FLOOR = 200`):** prose shorter than 200 characters skips `polish` (`lexicon`, cross-turn `echo`, and pack `polish.judges`). `guard` evaluates story constraints independently whenever a `DecisionModel` is bound.
  - **`lexicon`:** `[{ id, label?, pattern, tag?, max?, enabled? }]` — JS RegExp body (without `/…/`), scanned per non-dialogue segment within each sentence (short inline `“…”` scare-quotes remain visible). `tag`: `"cliche" | "filler" | "density" | "tone"` (default `"cliche"`, or `"density"` when `max > 0` per 1,000 chars). Pack rules with the same trimmed `pattern` override card rules.
  - **Pack `polish` (`Layer` only):** `{ echo?: boolean, judges?: [{ id, label, judge, scope?: "tail" | "paragraph", enabled? }] }`. `echo` detects cross-turn repetition across the last 5 turns (default `true`, whitelisting `names` and lore titles).
- **`heading`:** state path (`scene.place`) whose value titles each turn.
- **`storybook`:** `{ knots: [{ id, kind: "start" | "beat" | "end", title, brief, when?, pipeline?, diverts?: [{ to, when?, cue? }] }] }`. Validated by `storybook-graph`: ≥ 2 knots, ≥ 1 `start` and ≥ 1 `end`, unique IDs, valid divert targets, every knot reachable from `start`, every non-`end` knot able to reach an `end`. Active knots whose optional `when` holds enter `narrate` Zone 4 `<storybook>`; pure `when` diverts settle to fixpoint in 0ms, while `cue` diverts evaluate post-turn via `DecisionModel`.
  - **What moves the story:** a knot is entered only through a divert (`start` knots are active from the opening) and stays active, turn after turn, until one of its own diverts fires. A divert's `when` reads each turn's state and events, and an `{ event }` holds only on the turn that emits it: a divert gated on an event fires only from a knot already active on that turn. A knot's own `when` never moves the story; it only decides whether an active knot's brief reaches the narrator this turn. An `end` knot is reached like any other, through a divert from an active knot.
  - `world.story` shows every knot with how it stands (`start`, `kept`, `entered`, `left`, `unreached`) and each `when` with the values it read. It keeps nothing between calls: pass the last call's `activeKnots` to go on.
- **`pipeline`** (card, knot, command, story): `{ lookup?, narrate?, polish?, record?, theater?, offstage?, dream? }`.
  - Every switch is a boolean: `true` opens the stage, `false` closes it, and an omitted one inherits. A card does not choose how a stage runs. A stage loops over read-only probes when its role has a pack open for that work and its model takes tools, and is one call otherwise; both are the player's, in Agent settings.
  - **Two-phase plan freeze:** resolved once per turn _after_ `logic.act` and pure `when` diverts settle, so stepping into a knot with `narrate: true` narrates on that same turn. Active knots setting different switches for one stage refuse the turn before writing (`knot-pipeline-conflict`).
  - **Precedence:** `story → command → active knots → card → default`. An in-place retry keeps the plan it froze, subject to the story’s current shutdowns. A reword or edit keeps the original lookup facts and resolves a fresh plan.
  - **Stage rules:** `narrate: false` commits a rollbackable node with `proseStatus: "omitted"` and zero model calls; `record` and `theater` require an established scene (prose or supplied `facts`); `polish` never touches player-authored prose; `offstage: false` closes motifs, `cue` probes, and `dream` together; `dream: false` closes only background note consolidation (which otherwise triggers at 16,000 fresh tokens, when unkept turns exit the recent transcript ceiling, or at a boundary).
  - **Across a `boundary: true` passage:**
    - **Resets:** narrator transcript window, `window`-resident lore deliveries, and `echo` `recentProse` / active `motifs`.
    - **Keeps:** `state` fold, `lore` monotone unlock floors, `permanent`-resident lore, and all already-committed branch notes (`dream: false` stops automatic note consolidation, not recall of notes already written).

---

## Static Checks (`card check`)

Strict schema decode + `lint.ts` / `state-check.ts` / `state-authority.ts`. Unknown keys fail at their exact path (`schema`). Every JSON Pointer in `Cond`, `patches`, and `heading` is checked against `state.schema` (`state-path`, `state-type`, `state-band`, `state-patch`, `state-schema`). Additional rules: `duplicate-id`, `empty-greeting`, `empty-passage`, `empty-theater`, `bad-theater`, `composer-slot`, `empty-text`, `unfilled-name`, `unsupported-macro`, `inline-theater`, `view`, `media`, `lore`, `lexicon-pattern`, `theater`, `storybook-graph`, `knot-pipeline-conflict`, `unwired-condition`, `missing-condition`, `logic-owned-unwritten`, `logic-owned-uncreatable`, `logic-owned-in-list`. Inspect machine-readable diagnostics via `card check --json`.

Three more read words written for a model, and only ever warn; leave one standing when the words are right:

- `lore-judge-not-question`: an on-demand entry's `judge` does not read as a yes/no question of relevance.
- `lore-summary-risk`: its `summary` says when to trigger, or repeats the title, instead of what the entry knows.
- `state-prompt-baseline`: a short `x-prompt` does not say what keeps the current value.

---

## Appendix: Container Rules for `x-authority: logic`

The position of `"x-authority": "logic"` in `state.schema` sets its ownership scope:

1. **Mark on a container** (an object, nullable object, array, `additionalProperties` map, union, or union branch): `card.logic` alone creates, replaces, and deletes the container and everything under it.
2. **Mark on a leaf inside an unmarked container:** `record` and `setField` still create, replace, null out, switch branches on, or add/remove entries in the container; the owned leaf lives and dies with its container, while its value belongs exclusively to `card.logic`:
   - When `record` or `setField` rewrites an existing container, the harness preserves the owned leaf's current value automatically (omitting or restating the value succeeds; supplying a different value is refused by field name).
   - When `record` or `setField` creates a new container instance, the owned leaf receives its JSON Schema `default` (or stays absent until `logic.normalize` populates it). A `required` owned leaf inside a container others can create must therefore declare a schema `default`, or the mark must move up to the container (`logic-owned-uncreatable` error).
3. **Arrays vs. maps (`additionalProperties`):** Array items have positional index only, not stable identity. Whole-array drafts from `record` (or Code Mode) may edit items in place and append new items (taking defaults), whereas shortening or reordering an array whose items hold `x-authority: logic` fields is refused (`logic-owned-in-list` warning). When `record` must remove individual entries that carry logic-owned fields, model the collection as an ID-keyed object map (`additionalProperties`).
4. **Unwritten mark check:** Marking any path `x-authority: logic` on a card whose `logic` exports neither `act` nor `normalize` triggers `logic-owned-unwritten` (warn).
