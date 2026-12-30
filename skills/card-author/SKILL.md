---
name: card-author
description: Author, revise, test, or remaster Effect Tavern cards (`Card` YAML/JSON). Trigger on card prose/openings, `state`/`logic`/`pipeline`/`storybook`, `lore` gates, `theaters`, `views` (`ViewSpec`), SillyTavern porting, or `tavern card` / `tavern pack` CLI workflows.
---

# Card Author

Use canonical terms from `GLOSSARY.md`: `stage`, `turn`, `slot`, `band`, `state`, `patch`, `passage`, `boundary`, `lore`, `section`, `ContextPolicy`, `theater`, `catalog`, `ViewSpec`.

## 1. Creative Triage (Three Questions)

A card is declarative YAML/JSON validated by `Card` (`packages/runtime/src/card.ts`). Before declaring schemas, stages, or UI frames, answer three questions:

1. **What should the reader experience in this work?**
2. **Which facts must hold deterministically, which must remain hidden until earned, and which belong freely to the characters and player?**
3. **Introduce structure (`state`, `lore` gates, `logic`, `pipeline`, `storybook`) only for the first two.** Model observable, durable scene facts (whether a spare key was returned, which stone step the evening tide has reached) rather than numeric affection scorecards (`trust: 0..100`), leaving emotional nuance and interpretation to prose.

Keep the three runtime boundaries distinct:

- **Fact guarantee** (`state`, `x-authority: logic`, `logic.normalize` / `logic.act`, `patches`) — what is stored deterministically on the log tree and survives branching or reruns.
- **Information supply** (`<standing_context>`, `when`-gated `fiction` bands, `lore` gates, `<turn_state>`, `<world_interlude>`, `<storybook>`) — which facts enter a stage's prompt on a given turn.
- **Literary execution** (`narrate`, `polish`, `guard`) — voice, subtext, and pacing, executed by the prose model from author examples.

### Play Coordinates & Authoring Branches

Two coordinates set a card's play posture:

- **Player character.** Cards accept the player’s default persona when you omit `persona`. Supply `persona: { name?, text? }` only for a default identity the player can replace or clear in full. Only the active persona’s name binds `{{user}}`. For novels where the player directs from outside, describe that posture in prose/standing lore and omit both `persona` and `{{user}}`.
- **Standing context & writing pack:** Standing directives live in `lore` entries with `activation: "always"` (`at: "head"` shared across stages in `<standing_context>`, or `at: "tail"` on `narrate` only). A story mounts at most one writing pack (`tavern pack`) using the same `Entry` shape.

Branch the card's architecture by intent:

- **Pure character / fiction card** — `fiction` (character portrait + voice samples), `greetings`, and optional standing `lore`. Zero `state`, `logic`, or `views` required ([examples/starter.yaml](examples/starter.yaml)).
- **Evolving world & off-camera actions** — add `state` + `record` (`x-prompt`) for prose-judged facts, or `logic.act` + `pipeline` (`narrate: false`) for silent world steps whose selective `narrative` lines fold into `<world_interlude>` when conversation resumes ([examples/interlude.yaml](examples/interlude.yaml)). Add `passages` for chapter transitions (`boundary: true` / `end: true`), and external `storybook` knots only for genuine multi-act or branching-converging plots.
- **Custom reading surfaces** — add `theaters` for host-rendered side text or composer chips first; add sandboxed `views` (`inline`, `dock`, `stream`, `stage`; never sent to any model) when the card needs custom visual rendering or direct command controls ([references/views.md](references/views.md)).

**Before adding a theater, a role or media,** read "Choosing the mechanism" in [references/schema.md](references/schema.md) §6. It says which one fits what you want on the page, when each is written, and what the player must set up first.

### Stage switches and agent roles

With no `pipeline` overrides, a narrated turn runs `lookup (when needed) → narrate → polish → record ∥ theater → postState theaters → passage` with background `dream` enabled (set `pipeline: { dream: false }` only when `state` already carries everything a long story needs). Card, knot, or command `pipeline` switches close unneeded stages at zero model cost. Use booleans in `pipeline`, for example `pipeline: { record: true, dream: false }`. Omit a switch to inherit it. Players choose role models, Hats and external tools in Agent settings. Worldkeeper runs lookup, record and dream. On a tools-capable model, record can validate a proposal and commit within three steps. Narrator writes and polishes prose, Sweep handles lightweight work such as motifs, and Tavern Author assists in the workshop. A theater whose `agentRef` names a companion in `agents` is written by that role, in the order its `prompt.parts` declare.

## 2. Two-Hat Workflow

Build or revise cards in strict sequence:

1. **Hat 1 — Architect (Mechanism & Skeleton)**
   - Choose whether the player inhabits a character and how many openings to offer. For pure character cards, keep prose placeholders minimal and proceed directly to Hat 2 once `card check` passes.
   - For structured cards, wire `state` (`x-bands`, `x-hidden`, `x-authority: logic`, `x-prompt` per record-judged subtree), `logic` (`normalize`, `derive`, `act`), `over`, `lore` (`unlock`/`offer`/`sections`), `fiction` band `when` gates, a plain-language `condition` on every gated entry (and a shared `group` on entries that split one state dimension), `greetings`/`passages` (`patches`/`events`), `storybook` + `pipeline`, `theaters`, `catalogs`, `media`, and `views` using one-line prose placeholders.
   - **Completion criterion:** `bun run tavern card check <card>` reports zero errors with expected field meters and per-greeting state, and `bun run tavern card test <card> [scenario.yaml]` passes offline.
2. **Hat 2 — Novelist (Prose & Voice)**
   - Freeze the mechanism. Load [references/prose-craft.md](references/prose-craft.md) and fill `fiction`, `lore`, `greetings`, `passages`, `guard`, and `lexicon`.
   - **Completion criterion:** `card check` passes with zero `empty-text` or `unfilled-name` diagnostics, `card view` confirms prompt assembly across boundary states (`--plain` / `--pack`, `--stage`, `--state`; the narrate document is the request the turn after that opening sends, the greeting as its recent transcript; `--stage lookup` needs an `--input`, since a turn with no line asks lookup nothing), and `card view --views` (when `views` exist) confirms every view mounts and binds cleanly.

## 3. Author Prose Boundaries

When editing an existing card or running Workshop tools (`compile` / `sort` / `review`):

- **Preserve author prose verbatim** (`persona`, `fiction`, `lore`, `greetings`, `passages`, `x-prompt`, theater `text`, `judge`) unless explicitly asked to rewrite.
- **Leave newly compiled prose or rubric slots empty** (`empty-text` blocks install until authored).
- **Move whole paragraphs in source order** during `sort` without paraphrasing.
- **Edit a shelved card as changes, never as a rewrite.** Through the catalog, `cards.draft` with `edit` names the revision `cards.read` gave and sets each place it changes by JSON Pointer, an entry of a list by its `id` (`/lore/harbour/text`); everything it does not name stays as the author wrote it.
- **Wire an author's `condition` without touching the sentence.** An entry behind `{ any: [] }` with a `condition` is a wish waiting for its gate: replace that `when` (fiction) or `unlock` (lore), add the `state` it reads and what moves it, and check that the entry can open in play.
- **Never leave a gate without its words.** The author reads the workshop's Conditional prompts, not the `Cond`. Whenever you create or change a `when`, `unlock` or `offer` on `fiction` or `lore`, write or update that entry's `condition` in the same edit, and give entries that split one state dimension the same `group`. `cards.validate` and `cards.draft` warn `missing-condition` until you do.
- **Edit a field's words where the author reads them.** The workshop's State & outputs tab lists every state field and lets the author edit its `x-label` and `x-prompt`; types, enums, bounds, `initial` and `x-authority` come to you. Give each field the player or author meets an `x-label`.

## 4. Runnable Templates & Verification

Copy the closest working template. In chat, use `cards.validate` for diagnostics, then pass the draft ID to `prompt.preview` and the `world.*` operations. Chat never runs views. The offline checks below run in the player's CLI.

For a later turn, pass the `state`, `events` and (when present) `activeKnots` from `world.act` in `prompt.preview`'s `scene`. Add `scene.history` as turns with increasing `id`, optional `input` and required `prose`. The transcript replaces the opening. No previous action or lookup is replayed.

- **[examples/starter.yaml](examples/starter.yaml)** — Zero-state, zero-view character card with a portrait and voice samples in `fiction`, one standing `lore` premise, and a vivid opening.
- **[examples/interlude.yaml](examples/interlude.yaml)** + **[interlude.scenario.yaml](examples/interlude.scenario.yaml)** — Off-camera world progression (zero views): observable `tide` (`x-authority: logic`) vs hidden `ink_case` (`x-hidden: true`), silent `wait` turns (`narrate: false`, `proseStatus: omitted`), selective `logic.act` `narrative` folded into `<world_interlude>`, and two-phase plan freeze across a `storybook` `when` divert.
- **[examples/inline-strip.yaml](examples/inline-strip.yaml)** — `inline` status strip (`residency: latest`, `frame: { height: 112 }`) reading `state`, `x-bands` `meta.*`, and `logic.derive` alongside a `surface: composer` options theater.
- **[examples/status-view.yaml](examples/status-view.yaml)** + **[status-view.scenario.yaml](examples/status-view.scenario.yaml)** — `side` `dock` consuming `options` with tabs and `tavern.fill`, paired with a per-turn `inline` view (`residency: turn`) keeping a fixed visual look. Its radio is written by a companion the card brings (`agents`, `works.product`), its `options` by Sweep.
- **[examples/stream-letters.yaml](examples/stream-letters.yaml)** + **[stream-letters.scenario.yaml](examples/stream-letters.scenario.yaml)** — `stream` view replacing the reading flow: one DOM row per turn via `history:delta`, live `draft` at target floor, bounded `history` with `tavern.earlier`, swipe/retry/stop, and `mountOnEmpty` cover (`tavern.greet`). An optional companion (`works.media`) sketches a thing a letter describes, and the view keeps each picture and voice under its letter by `itemId`.
- **[examples/stage-caravan.yaml](examples/stage-caravan.yaml)** + **[stage-caravan.scenario.yaml](examples/stage-caravan.scenario.yaml)** — `stage` view (`chrome: minimal`, `mountOnEmpty: true`, `greetings: []`): character creation via `tavern.previewAct` + `tavern.advance({ action })`, then seeded road turns on the same stage.
- **Full-scale samples:** [samples/ferry/ferry.yaml](../../samples/ferry/ferry.yaml) (bundled media `catalogs`, portraits, after-paragraph illustrations, `tavern.media` + lightbox, bundled audio score, `scene` and `postState` theaters side by side) and [samples/life-of-pi/life-of-pi.yaml](../../samples/life-of-pi/life-of-pi.yaml) (multi-day `passages` with `boundary: true` and `end: true`, append-only day log, `logic.normalize` clock lock).
- **One-command offline loop:**
  ```sh
  skills/card-author/scripts/verify-card.sh <card.yaml|card-dir> [scenario.yaml]
  ```
- **CLI flags:** Run `bun run tavern card --help` and `bun run tavern pack --help` (`<subcommand> --help`; `--json` supported everywhere).

## 5. References

- **`Card` schema, `logic.act`, `x-authority` & `pipeline`** — [references/schema.md](references/schema.md): stage visibility matrix, `state` (`x-hidden` vs `x-authority: logic` + container rules), `logic` (`normalize`, `derive`, `act` → `<world_interlude>`), `pipeline` two-phase freeze & `boundary: true` resets, `lore` gates, `theaters`/`catalogs`, `polish` (`lexicon`, 200-char floor), `storybook`, static lint codes.
- **Frontend `views` (`ViewSpec` & `window.tavern`)** — [references/views.md](references/views.md): `inline` / `dock` / `stream` / `stage` surfaces, declared `frame` boxes, `mountOnEmpty`, WebKit `colorScheme`, `turn ⊥ draft`, `history:delta`, write commands & `previewAct`, `tavern card types`.
- **Prose craft, authenticity & standing directives** — [references/prose-craft.md](references/prose-craft.md): Hat 2 fiction baseline, emotional vs clinical authenticity, collaborative standing entries, teaching voice by example.
- **Design invariants & live-verified fixtures** — [references/pitfalls.md](references/pitfalls.md): observable-fact modeling, `x-prompt` latching switches, descriptive `fiction` bands, multi-opening `patches`, fixture card catalog.
- **SillyTavern porting, Workshop CLI & `scenario.yaml`** — [references/workshop-and-testing.md](references/workshop-and-testing.md): V2/V3 `unroll → sort` mapping, `compile` / `review`, zero-token `scenario.yaml` steps (`action`, `act`, `proseStatus: omitted`).
