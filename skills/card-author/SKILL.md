---
name: card-author
description: Author, revise, test, or remaster cards for Effect Tavern. Trigger when editing a card YAML, designing state/lore/theaters/views/openings, porting a SillyTavern card, or running `tavern card` tools.
---

# Card Author

Use canonical terms from `GLOSSARY.md`: `stage`, `turn`, `slot`, `band`, `state`, `patch`, `passage`, `boundary`, `lore`, `section`, `ContextPolicy`, `theater`, `catalog`, `ViewSpec`.

## 1. Core Model

A card is declarative YAML/JSON validated by `Card` (`packages/runtime/src/card.ts`). Lore and recall can enable lookup.

Two coordinates shape a card's default play mode:

- **Player character (`persona` vs. `hasPlayerCharacter: false`):** Default (or `persona: { name?, text? }`) → `rp` (player inhabits a character; `{{user}}` binds `persona.name`). `hasPlayerCharacter: false` → `novel` (player directs from outside; model writes everyone).
- **Standing instructions & writing pack:** Reusable standing instructions live in `lore` entries with `activation: "always"` and a single `text` body (`at: "head"` shared in `<standing_context>`, or `at: "tail"` on `narrate` only). Each story selects at most one writing pack (`tavern pack`) whose entries use the same `Entry` shape.

Turn spine: `lookup (when needed) → narrate → polish → record ∥ theater → passage`. A player may continue after a failed record or passage. Design later turns to read the state actually committed. A record rerun refolds descendants, and a passage can open only on a leaf.

- **`narrate`** is the only stage that reads `fiction` and `transcript`. Numbers reach prose through `when`-gated `fiction` bands; the narrator also sees the visible state tree, never `x-hidden` fields.
- **`record`** reads the prose and writes a state update guided by each field's `x-prompt` (light cards use single-step structured output; nested/array state trees or cards with `logic` automatically run sandboxed Code Mode); the host merges it, runs `logic.normalize`, validates it against the schema, and stores a JsonPatch.
- **Heterogeneous stage routing:** Recommend pairing a flagship prose model for `narrate` with a fast, high-discipline model for off-stage `record` / `lookup` and the background `direct` route (motifs, dreams). Code Mode turns on by itself: for `lookup` when the catalog is too big to list whole, for `record` when state is complex or has `logic.normalize`.
- **Separation of concerns:** Prompt framing belongs to the runtime (`request.ts` / `Hat`); story constraints belong to `guard` (semantic polish); slop rewrites belong to `lexicon` (`polish`); UI status bars, panels, docks, a reading flow of the card's own, and interactive game stages belong to `views` (`ViewSpec` / Frontend Provider, never sent to any model).
- **Dreaming (`pipeline.dream`) & External Storybook (`storybook`):** Background dreaming is on by default for every card (set `pipeline: { dream: false }` only if `state` already carries everything a long story needs). Leave `storybook` unset for free-form RP and open sandboxes — put enduring world premise in `fiction` or `always` `lore`. Use an external `storybook` (`.storybook.yaml` / `.storybook.json`, validated by `tavern card check`) only for genuine multi-act / branching-converging plots: declare at least one `start` and one `end` knot (`id`, `kind`, `title`, `brief`, optional `when`, `diverts: [{ to, when?, cue? }]`). Every knot must be reachable from `start`, and every non-`end` knot must have a path to an `end`. Pure `when` diverts advance in 0ms post-`record`; semantic `cue` diverts evaluate backward via `DecisionModel` (staying put if absent or blocked).

## 2. Two-Hat Workflow

Build or revise cards in strict order:

1. **Hat 1 — Architect (Mechanism & Skeleton)**
   - Keep prose to one-line placeholders.
   - Set the player identity (`persona` and `hasPlayerCharacter`), the `state` tree (`x-bands` where staged, an `x-prompt` per judged subtree), `logic` for invariants and counts, `over`, `lore` (`unlock`/`offer`/`sections`), `fiction` band `when` conditions, `greetings` (`patches`/`note`), `passages`, `theaters`, `catalogs`, `media`, and `views`.
   - **Done when:** `bun run tavern card check <card>` reports zero errors with expected field meters and per-greeting state, and `bun run tavern card test <card> [scenario.yaml]` passes.
2. **Hat 2 — Novelist (Prose & Voice)**
   - Freeze the mechanism. Load [references/prose-craft.md](references/prose-craft.md) for prose, authenticity, and standing-instruction discipline. Fill `fiction`, `lore`, `greetings`, `passages`, `guard`, and `lexicon`.
   - **Done when:** `card check` passes (`empty-text`, `unfilled-name`), `card view` confirms prompt assembly across boundary states (including `--pack` / `--plain`, `--stage polish`, `--input` / `--note`, and `omitted` traces), and `card view --views --scenario <file>` confirms every view mounts and binds cleanly.

## 3. Author Prose Boundaries

When editing an existing card or running Workshop tools (`compile` / `sort` / `review`):

- **Preserve author prose verbatim** (`persona`, `fiction`, `lore`, `greetings`, `passages`, `x-prompt`, theater `text`, `judge`) unless explicitly asked to rewrite.
- **Leave newly created prose or rubric slots empty** when compiling mechanics (`empty-text` blocks install until filled).
- **`sort` moves whole paragraphs** in source order without paraphrasing.

## 4. Runnable Templates & Verification

Start from a working file rather than from scratch, and verify offline with zero model tokens:

- **[examples/starter.yaml](examples/starter.yaml)** — Minimal neutral template (state tree with `x-bands` + `meta.*`, `logic.derive`, a composer theater, an inline `ViewSpec` with a declared `frame` and its own CSS, read through `window.tavern`). Copy to start a new card.
- **[examples/status-view.yaml](examples/status-view.yaml)** + **[status-view.scenario.yaml](examples/status-view.scenario.yaml)** — Full view showcase (a side dock consuming `options` with tabs and `tavern.fill`, a per-turn inline view with a fixed look, `derived`). For pictures (bundled `catalogs`, portraits, illustrations, gallery, `tavern.media`) see `samples/ferry/`, a card folder carrying its own files.
- **[examples/stream-letters.yaml](examples/stream-letters.yaml)** + **[stream-letters.scenario.yaml](examples/stream-letters.scenario.yaml)** — L3: a `stream` view that is the reading flow (letters to a lighthouse), one DOM row per turn kept by `history:delta`, the draft at its floor, a bounded `history` window with `tavern.earlier`, swipe, retry and stop, and a cover that opens the greeting on the empty story (`mountOnEmpty`).
- **[examples/stage-caravan.yaml](examples/stage-caravan.yaml)** + **[stage-caravan.scenario.yaml](examples/stage-caravan.scenario.yaml)** — L4: a `stage` with `chrome: minimal` on a card with no greetings, mounted on the empty story (`mountOnEmpty`). The empty story is its character creation through the card's own `logic.act` (`tavern.previewAct`, then `tavern.advance({ action })`), and the same stage plays the road as narrated turns. The scenario plays creation and two days offline with `action` steps.
- **[scripts/verify-card.sh](scripts/verify-card.sh)** — One-command offline check loop:
  ```sh
  skills/card-author/scripts/verify-card.sh <card.yaml> [scenario.yaml]
  ```
- **CLI discovery:** Run `bun run tavern card --help` and `bun run tavern pack --help` (and `<subcommand> --help`) for exact flags (`card init|check|view|test|unroll|compile|sort|review|install|bundle`; `check`, `install` and `bundle` take a card folder or `.zip` carrying its media files, `pack check|list|install|export|remove|use`). All subcommands support `--json`.

## 5. References (Load On Demand)

- **[references/schema.md](references/schema.md)** — Load when mapping concepts to `Card` fields: the `state` tree and its `x-*` annotations, `logic`, patches, `lore`/`sections`/`ContextPolicy`, `theaters`/`catalogs`, `Cond`, or static lint codes.
- **[references/views.md](references/views.md)** — Load when writing or debugging `views` (`ViewSpec` / Frontend Provider): theater or view, the four surfaces (`inline`, `dock`, `stream`, `stage`) with `frame`, `residency` and `chrome`, the empty story and `mountOnEmpty`, the document and light/dark, reading the story (`turn` and `draft`, `history` and its deltas), the commands and `previewAct`, `tavern card types`.
- **[references/prose-craft.md](references/prose-craft.md)** — Load during Hat 2 (Novelist) when writing card prose, `greetings`, or standing voice/pacing instructions: authenticity, committing to a premise's internal logic, and collaborative vs. wishful prompts.
- **[references/pitfalls.md](references/pitfalls.md)** — Load when writing `x-prompt` judgments, multi-opening state, `persona` vs. `fiction` placement, or surveying live-verified fixture cards.
- **[references/workshop-and-testing.md](references/workshop-and-testing.md)** — Load when porting a SillyTavern V2/V3 card (`unroll` → `sort`), running Workshop CLI commands, or authoring `scenario.yaml` assertions.
