---
title: Causal log tree and CoW storage
description: Pure root-to-head branch folding, LayerFS-inspired content-addressed checkpoints, dehydrated call traces, and recovery invariants.
---

## Architectural thesis: two orthogonal temporal structures

Legacy roleplay clients store flat message arrays with inline `swipes[]`, duplicate entire chat files to branch a story, and lose historical prompts the moment a card or preset is edited. Conversely, per-keystroke version history floods authoring tools with uncurated noise.

Effect Tavern models play and authoring as two distinct, orthogonal temporal structures backed by one content-addressed SQLite store (identical across desktop Bun SQLite and mobile/desktop MyGo WebView `/__db`):

1. **Play is a zero-copy causal tree (`Log`, `log.ts`).** Every conversation is an immutable-parent tree with a single active `head` cursor. Nodes (`Turn`) never store derived world snapshots; they store **delta facts partitioned by causal provenance** (`pre` → `record` → ordered `amendments`), `deliveries`, `recalledNotes`, `noteOps`, and `frozenPlan`. Every world projection (`state`, `derived`, `meta`, `lore` unlock floors, `window`, `Notes`) is a pure fold along `root → node`. Branching at turn 100 allocates zero copied turns, and recalculating `record` on an ancestor replaces only that node's `record` slot while descendants refold their preserved `pre` and `amendments` over it.
2. **Authoring is deliberate copy-on-write anchoring (`Checkpoint`, `checkpoint.ts`).** Live autosaves mutate the working asset row directly for crash safety, while a single explicit `Checkpoint` anchor references an immutable, normalized content-addressed body. Drawing on LayerFS, canonical JSON payloads (`canonicalJson`) are stored once by SHA-256 `ObjectId` in `blob` with reference-counted garbage collection—giving authors deliberate `pin` / `revert` control without keystroke clutter.

## Four recovery primitives (never conflate them)

| Recovery intent                                                                     | Mechanism                                                    | Scope and precondition                                                                                                                    | Catalog / surface boundary                                                            |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Restore an authored `card`, `hat`, `pack`, or `persona` to its last pinned baseline | Asset `Checkpoint` (`pin` / `revert`)                        | Replaces working row with `anchor.hash` (can discard multiple intermediate autosaves; single anchor, no multi-step history)               | Library / Workshop UI & HTTP/CLI (`checkpoint.ts`), outside catalog tools             |
| Reverse one specific catalog settings write or opened shelf-card edit               | `MutationReceipt` (`receipts.list` → `receipts.undo`)        | Atomic inverse CAS write; requires target's current hash to equal the receipt's `after` hash (`conflict` if edited since)                 | Catalog tools (`handbook/config-and-writes`), retains newest `32` receipts per target |
| Explore an alternate scene, roll, or prose edit without destroying existing turns   | `Log` sibling branch (`reword`, `swipe`, `edit`, `checkout`) | Appends a sibling node sharing ancestor prefix; switching `head` is $O(1)$                                                                | Story commands (`handbook/runtime`)                                                   |
| Inspect the exact wire messages and tool definition a past model call actually saw  | Retained `Call.trace` (`storyCalls`)                         | Exact historical request as sent (independent of later card/hat edits), retained for the `200` most recently filed nodes per conversation | Inspector UI, CLI, and bound `diagnostics.*` (`handbook/diagnostics`)                 |

A `CardDraft` (`cards.draft`) is separate from all four: an isolated staging candidate in `blob` that touches neither the `Shelf` nor `Checkpoint` anchors until opened by the player.

## Canonical normalization and checkpoint CAS (`checkpoint.ts`)

`checkpointValue` canonicalizes each asset before hashing (`checkpointObject`) so semantically identical states share one SHA-256 `ObjectId`:

- `card` and `pack`: Strips redundant default switches (`enabled: true` on `lore`, `fiction`, `entries`, `lexicon`; `on: true` on `theaters`).
- `hat`: Runs `normalizeHatDelivery` (stripping `toolChoice`, `tool`, and `wrap` unless `deliver === "tool"`).
- `persona`: Projects canonical `{ id, name, text }`.

`deriveStanding` compares `working.hash` against `anchor.hash` (`clean` when equal, `drifted` when diverged). `pin` and `revert` pass through pure `decideCheckpoint`, which enforces strict optimistic concurrency over `(expectedWorkingHash, expectedAnchorHash, rev)`:

- Any concurrent autosave or repin returns `checkpoint-changed` with fresh standing—reread both sides before retrying.
- `revert` re-validates live cross-asset invariants before landing (for example, returning `checkpoint-conflict` / `hat-name-taken` if another hat claimed the anchored name meanwhile) and restores `origin.edited` relative to external `Depot` or file provenance.

## Node state folding and provenance isolation (`turn-fold.ts`, `derived.ts`)

Along any `root → node` path, state folds deterministically per node in strict provenance order:

```text
prevState ──pre──▶ ──record──▶ ──amendments[0..k]──▶ nextState
```

- `pre`: Greeting `patches`/`events` on node 0, passage `patches`/`events` on transition nodes, or pre-turn `logic.act` output locked with its deterministic seed (`actCount` seed 1).
- `record`: Validated patches extracted from established prose or command `facts` (passing `logic.normalize` and `x-authority` guards; `x-fold: "append"` arrays append items).
- `amendments`: Post-settlement in-place `act` moves (drawing seeds `2..n` from `actCount`) and player `setField` edits in chronological order. An amendment targeting a JSON Pointer path that no longer exists after an ancestor `record` rerun is safely skipped during the fold while remaining preserved in storage.

## Dehydrated `Call.trace` retention and shared CAS GC (`sqlite-calls.ts`)

Recompiling a past turn against today's card and routing cannot prove what an upstream model received forty turns ago, yet storing forty full copies of `<standing_context>` would bloat SQLite.

- **Chunk dehydration (`stored-call.ts`):** When filing `Call` or `ChatCall` traces, `dehydrateCall` extracts eligible UTF-8 strings of `≥ 128` bytes—including the shared content segments inside `wrap: true` delivery tool descriptions while preserving outer role framing—into the `blob` table, linking them via `call_ref`. Repeated standing context, fiction, and transcript prefixes are stored once across hundreds of calls.
- **200-node rolling LRU (`traced = 200`):** Traces are retained for the `200` most recently filed nodes per conversation across all branches (`order by max(seq) desc`). Filing new calls on an older node (such as `runStage` or `retry`) refreshes its recency rank. Eviction beyond `200` nodes deletes `call` and `call_ref` rows and garbage-collects unreferenced `blob` hashes, leaving `node`, `node_text`, and story prose 100% untouched.
- **Reference-counted reachability (`gcHashesSteps`):** A `blob` hash is reclaimed only when zero live references remain across `checkpoint`, `call_ref`, `note` (`NoteText`), chat tool outputs, `receipt` (`before`/`after` snapshots), and `draft`. Bundled card media uses a separate SHA-256 magic-byte-verified pool (`/__media/<sha256>.<ext>`, closed `MEDIA_FORMATS`, SVG excluded) tracked across shelf cards and card checkpoints.
