---
title: Causal log tree and CoW storage
description: Pure root-to-head branch folding, content-addressed checkpoints, dehydrated call traces, and recovery boundaries.
---

## Branching play, deliberate checkpoints

Storage serves two different human rhythms without cluttering either:

1. **Play branches freely (`Log`, `log.ts`).** A conversation is an append/amend tree with one `head` cursor. Nodes (`Turn`) store **delta facts by provenance** (`pre` → `record` → ordered `amendments`), `deliveries`, `recalledNotes`, `externalEvidence`, `noteOps`, and `frozenPlan`—never derived world snapshots. State, `derived` values, `lore` unlock floors, transcript windows, and `Notes` are pure folds along `root → node`. Trying another choice at turn 100 copies nothing, and recalculating an ancestor's `record` replaces that slot alone while descendants refold their own `pre` and `amendments`.
2. **Authoring anchors deliberately (`Checkpoint`, `checkpoint.ts`).** Autosave updates the working row so work survives interruptions, while one explicit `Checkpoint` pin holds the last version the author chose to keep and named anchors hold as many milestones as they mark—avoiding an uncurated pile of per-keystroke saves. Inspired by LayerFS, normalized JSON bodies (`canonicalJson`) live once by SHA-256 `ObjectId` in SQLite's `blob` table with reference-counted cleanup, behaving identically on desktop Bun and mobile MyGo `/__db`.

## Five recovery paths

| What the person wants back                      | Mechanism                                             | Precondition and effect                                                                                        | Surface                                                               |
| ----------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Last pinned `card`, `hat`, `pack`, or `persona` | Asset `Checkpoint` (`pin` / `revert`)                 | Replaces working row with `anchor.hash` (discards unpinned autosaves; single pin)                              | Library / Workshop UI, HTTP & CLI (`checkpoint.ts`)                   |
| A named milestone of one of those               | Named anchor (`/anchors/:kind/:id`)                   | CAS restore on the working revision; never evicted, and absent from the catalog                                | HTTP (`library-checkpoints.ts`)                                       |
| One settings change or opened shelf-card edit   | `MutationReceipt` (`receipts.list` → `receipts.undo`) | Inverse three-way merge over the target as it stands (`conflict` where a later edit touched the same place)    | Catalog tools (`handbook/config-and-writes`), newest `32` per target  |
| An alternate version of a scene                 | `Log` sibling (`reword`, `swipe`, `edit`, `checkout`) | Adds or selects a branch sharing ancestor nodes                                                                | Story commands (`handbook/runtime`)                                   |
| What a historical model call actually received  | Retained `Call.trace` (`storyCalls`)                  | Exact wire messages and tool definition as sent, kept for the `200` most recently filed nodes per conversation | Inspector UI, CLI, and bound `diagnostics.*` (`handbook/diagnostics`) |

A `CardDraft` (`cards.draft`) stands apart from all five: a staged candidate in `blob` that leaves both the `Shelf` and every anchor untouched until the player opens it.

## Canonical normalization and checkpoint CAS (`checkpoint.ts`)

`normalizedAsset` gives every asset the one shape it is hashed, compared and merged in, so the Workshop, the catalog, drafts and anchors name the same state by the same revision:

- `card` and `pack`: Writes default switches out (`enabled: true` on `lore`, `fiction`, `entries`, `lexicon`; `on: true` on `theaters`).
- `hat`: Runs `normalizeHatDelivery` (keeping `toolChoice`, `tool`, and `wrap` only when `deliver === "tool"`).
- `persona`: Projects `{ id, name, text }`.
- `provider`: Leaves out `endpoints`, `secret`, `headers` and `proxy`.

`deriveStanding` compares `working.hash` with `anchor.hash` (`clean` vs `drifted`). `decideCheckpoint` checks `(expectedWorkingHash, expectedAnchorHash, rev)` optimistically:

- Concurrent autosaves or repins return `checkpoint-changed` with updated standing; reread before acting.
- `revert` rechecks cross-asset rules (returning `checkpoint-conflict` such as `hat-name-taken` if another hat took the old name) and restores `origin.edited` relative to `Depot` or file origin.

## Per-node state fold (`turn-fold.ts`, `derived.ts`)

Each node along `root → node` folds in provenance order:

```text
prevState ──pre──▶ ──record──▶ ──amendments[0..k]──▶ nextState
```

- `pre`: Opening `patches`/`events` on node 0, passage `patches`/`events` on transition nodes, or pre-turn `logic.act` locked with seed 1 (`actCount`).
- `record`: Schema-validated patches from prose or command `facts` (after `logic.normalize` and `x-authority` checks; `x-fold: "append"` arrays append).
- `amendments`: Post-settlement `act` calls (seeds `2..n`) and player `setField` edits in order. An op whose target path disappeared after an earlier `record` rerun is skipped during the fold and kept in storage.

## Dehydrated `Call.trace` and shared `blob` GC (`sqlite-calls.ts`)

Rerendering a turn against current assets cannot recover what a model saw forty turns ago, while storing forty full copies of `<standing_context>` wastes disk.

- **Chunk deduplication (`stored-call.ts`):** `dehydrateCall` moves eligible UTF-8 strings of `≥ 128` bytes—including shared context segments inside `wrap: true` tool descriptions—into `blob` via `call_ref`, storing repeated framing and history once.
- **200-node window (`traced = 200`):** Each conversation retains traces for its `200` most recently filed nodes across branches (`order by max(seq) desc`). Filing new calls on an older node refreshes its position. Evicting old traces removes `call` and `call_ref` rows without touching story `node` rows or prose.
- **Shared reachability (`gcHashesSteps`):** A `blob` row is deleted only after its last reference disappears across `anchor`, `call_ref`, `note` (`NoteText`), chat tool outputs, `receipt`, and `draft` (its head, base and steps). Bundled card media lives in a separate magic-byte-checked SHA-256 pool (`/__media/<sha256>.<ext>`, closed `MEDIA_FORMATS`, no SVG) with five kinds of reference (`GC_SQL`): shelf cards (`card_media`), card anchors (`anchor_media`), nodes (`node_media`, `legacy_node_media`) and running work (`media_stage`). A node holds what its records name (`node_media`: `Turn.generatedMedia`, a chat call's `media`), never what its words spell. Nodes from before v52 may show media by an address in their text alone: `legacy_node_media` keeps those until the node goes, and nothing adds to it. What a run's outside tools made waits in `media_stage` under its lease until a node takes it or the run ends; bytes whose row could not be written, their story deleted meanwhile, are taken back at once.
