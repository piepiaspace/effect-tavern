---
title: Context Engine and Dreaming
description: Separation of Plane 0 verbatim evidence, deterministic working windows, and off-stage revisable Dream notes.
---

## Architectural thesis: durable evidence ⊥ working window ⊥ revisable interpretation

Classical roleplay memory fails in two opposite directions: destructive rolling summaries overwrite raw dialogue (erasing literal clues, lies, and phrasing whose meaning inverts chapters later), while numeric state scorecards (`trust: 0..100`) collapse human subtext into rigid mechanics.

Effect Tavern's Context Engine enforces a three-plane architecture drawing on Obelisk's evidence separation and Anthropic's Dreaming loop:

1. **Plane 0 — Immutable episodic evidence (`StoryContextPort`).** The branch log preserves verbatim player lines, narrator prose, and creator-authored `<world_interlude>` facts—including unreliable testimony and character falsehoods. Retrieval (`history_search`, `history_read`) queries `ancestors(anchorNodeId)` directly without mutating or summarizing the record.
2. **Working view — Deterministic window and lore residency (`context.ts`, `projection.ts`).** Each turn exposes a pure `8,192`-stride recent transcript window (`routing.budget.ceiling`) plus authorized lore snapshots (`always`, `permanent`, `window`, `turn`). No dynamic text is ever spliced at numeric chat depths (`@D4`), keeping the historical prefix cache-stable.
3. **Revisable interpretation — Branch-folded `Notes` (`Dream`).** Asynchronous off-stage consolidation distills long-horizon narrative threads into keyed markdown bodies backed by explicit `turnRefs`. **Notes hold narrative interpretation with zero mechanical authority**: hard rules and unlock gates belong in `Card.state` + `Card.logic`; evolving motives, unresolved tensions, and character history belong in `Notes`.

## Choosing the right state and memory representation

| Narrative responsibility                                   | Canonical mechanism                                              | Boundary invariant                                                                                                                                                       |
| ---------------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Immediate voice, cadence, and active dialogue              | Recent transcript (`Budget`)                                     | Pure stride-aligned slice of `projectModelTranscript`; silent mechanics fold into `<world_interlude>`.                                                                   |
| Verbatim wording of an earlier scene or promise            | `StoryContextPort` (`history_search` / `history_read`)           | Strictly branch-isolated to `ancestors(anchorNodeId)` and capped at `MAX_EVIDENCE_BYTES` (`32 KiB`).                                                                     |
| Deterministic rules, resources, inventory, chapter locks   | `Card.state` + `Card.logic` (`x-hidden`, `x-authority: "logic"`) | `x-hidden` governs visibility (hidden from player and `narrate`, visible to `record`); `x-authority: "logic"` governs write authority (refuses `record` and `setField`). |
| Author-authored world truth and progressive secrets        | `Card.lore` (`unlock` floors, `offer` windows, `sections`)       | `unlock` is a monotone branch floor; `offer` is a per-turn condition; `sections` (`card:<id>#<sec>`) load on demand after their parent face is accessible.               |
| Authored multi-act plot topology                           | `Card.storybook` (`knots` & `diverts`)                           | Active knots project zero-spoiler briefs into `<storybook>`; `when` settles in `0ms`, `cue` via `DecisionModel`.                                                         |
| Long-horizon interpersonal shifts and revisable hypotheses | `Notes` consolidated by `Dream`                                  | Keyed (`1..4` path segments), `≤ 200`-char summary, `≤ 16 KiB` body, up to `32` branch-verified `turnRefs`. Never gates conditions or overrides player agency.           |

## Dreaming protocol: Verify → Enrich → Organize (`dream.ts`)

`Dream` runs off-stage over the `direct` model route (`direct` vs `agent` execution controlled by `FrozenPlan.dream`). Given `<state>`, the `<notes count="…" complete="…">` directory, and a `<turns>` slice, consolidation executes three disciplined moves:

1. **Verify (Full-Read Integrity Guard).** Before updating an existing note key, the run must read that note's complete body without truncation (`notes_read` in `agent` mode, or full `<note_bodies>` injection in `direct` mode). `planDream` hard-rejects any rewrite of an existing key absent from `readNotes` (`"rewritten without reading it whole first"`). Because `tool-budget.ts` refuses payloads over `16,384` bytes with `result_too_large` instead of truncating, partial reads never masquerade as full reads. When new turns overturn an earlier assumption, preserve the distinction between observed fact and a character's claim, citing both turns.
2. **Enrich.** Record durable consequences that future scenes need once these turns leave the transcript window; leave genuine ambiguity open; emit `{}` when a quiet slice warrants no note mutation.
3. **Organize.** Merge duplicate subjects (`forget` obsolete keys), front-load the current state of affairs, cross-reference related notes with `[[other/key]]`, and cite existing branch nodes in `turnRefs` (`planUpsert` validates branch membership and retains the newest `32` distinct node IDs).

## Cadence, slicing, and concurrent branch safety

- **Wake triggers (when `offstage` and `dream` are open):**
  1. `16,000` fresh transcript tokens (`DREAM_AFTER_TOKENS`) accumulated since the last `Turn.dreamt` mark on the branch;
  2. The oldest unprocessed prose turn falling outside the next turn's active narrate window (ensuring notes consolidate right as primary prose turns dormant);
  3. A `boundary: true` passage node;
  4. An explicit `dream` command (bypasses automatic gates and drains all pending slices sequentially up to the target node).
     After an automatic failure on a branch, retries back off until `8,000` additional fresh tokens or a `boundary: true` arrives.
- **Contiguous prefix slicing:** Each pass takes the oldest contiguous unprocessed turns fitting `32,000` tokens (`MAX_DREAM_TOKENS`); a single turn exceeding `32,000` tokens travels alone and whole so no turn is ever skipped.
- **Landing and conflict resolution:** Operations (`noteOps`) and `dreamt: true` attach to the last node covered by the slice (which may precede `story.head` while play continues). `withoutTouched` drops mutations to any key modified concurrently by the player (`setNote` / `forgetNote`) or an intervening write since the pass began. Note bodies live as content-addressed SHA-256 blobs (`NoteText`).

## Dormancy, `lookup` recall, and diagnosing missing memory

Trace missing long-term recall through five deterministic invariants:

1. **Branch lineage:** `Notes` in force at `anchorNodeId` are the pure fold of `noteOps` along `root → anchorNodeId`. Edits or dreams on a sibling fork are invisible on this branch.
2. **Dormancy gate:** A note is eligible for `lookup` recall **if and only if at least one of its `turnRefs` lies outside the active narrate window**. When every cited turn is still inside the window, `narrate` already reads the primary scenes directly, so `lookup` omits the note by design. Increasing `routing.budget.ceiling` expands verbatim history while intentionally shrinking the dormant-note pool.
3. **Recallable turn gate (`pre-turn.ts`):** On a turn with player input, `lookup` evaluates unread `on_demand` lore/sections and dormant notes. On an inputless turn that told world facts (`logic.act` `narrative` or command `facts`), `lookup` evaluates only `judge`-bearing lore and dormant notes. Purely silent internal steps run no `lookup`.
4. **Peek vs commitment:** When small (`≤ 256` catalog units, `≤ 10,000` chars, and `≤ 64` dormant notes), a `DecisionModel` settles lore and dormant notes in one probability pass (`p > 0.5`, top 8 each). Otherwise `lookup` runs its model/agent pass: calling `notes_read` or `lore_read` during investigation is strictly a peek—the agent must include selected IDs/keys in `commit({ deliver, recallNotes })` (or `narrate` in `agent` mode must peek them directly).
5. **Replay reuse:** `Turn.recalledNotes` freezes the exact `bodyHash` delivered on that turn. `retry`, `reword`, and `edit` reuse that frozen recall snapshot; only `swipe` or a subsequent turn runs fresh `lookup` over updated notes.
