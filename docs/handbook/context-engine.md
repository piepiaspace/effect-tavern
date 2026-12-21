---
title: Context Engine and Dreaming
description: Plane 0 verbatim evidence, deterministic working windows, and revisable Dream notes without mechanical overreach.
---

## Evidence, working window, and revisable readings

Human stories rely on ambiguity, unreliable testimony, and lines whose meaning shifts chapters later. Compressing dialogue into destructive rolling summaries erases the literal words; encoding relationships as `trust: 0..100` turns subtext into a scorecard.

The Context Engine keeps three planes distinct (after Obelisk's evidence separation and Anthropic's Dreaming loop):

1. **Plane 0 — Verbatim branch evidence (`StoryContextPort`).** The log preserves player lines, prose, and `<world_interlude>` facts verbatim—lies and misunderstandings included. `history_search` and `history_read` query `ancestors(anchorNodeId)` directly without rewriting the past.
2. **Working window (`context.ts`, `projection.ts`).** Each turn reads a pure `8,192`-stride transcript slice (`routing.budget.ceiling`) plus delivered lore (`always`, `permanent`, `window`, `turn`). Turn-specific context lands at the tail rather than at numeric chat depths (`@D4`), preserving the historical prefix.
3. **Revisable notes (`Dream`).** Off-stage consolidation records long-range threads as keyed markdown notes backed by `turnRefs`. **Notes carry memory, never mechanical authority**: rules and locks belong in `Card.state` + `Card.logic`; human motives, debts, and open questions stay in `Notes` and prose, leaving the player free to act against expectations.

## Choosing where a fact belongs

| Role in the story                                    | Mechanism                                                        | Boundary                                                                                                                                        |
| ---------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Immediate voice, rhythm, and active exchange         | Recent transcript (`Budget`)                                     | Stride-aligned slice of `projectModelTranscript`; silent steps fold into `<world_interlude>`.                                                   |
| Exact wording of an earlier promise or clue          | `StoryContextPort` (`history_search` / `history_read`)           | Branch-isolated to `ancestors(anchorNodeId)`, capped at `MAX_EVIDENCE_BYTES` (`32 KiB`).                                                        |
| Observable world facts, inventory, chapter rules     | `Card.state` + `Card.logic` (`x-hidden`, `x-authority: "logic"`) | `x-hidden` hides from player and `narrate` (`record` still reads/writes); `x-authority: "logic"` restricts writes to `card.logic`.              |
| Authored world background and progressive secrets    | `Card.lore` (`unlock`, `offer`, `sections`)                      | `unlock` is a monotone branch floor; `offer` is a per-turn window; `sections` (`card:<id>#<sec>`) load on demand once the parent is accessible. |
| Authored multi-act plot structure                    | `Card.storybook` (`knots` & `diverts`)                           | Active knots project into `<storybook>` without spoilers; `when` settles in `0ms`, `cue` via `DecisionModel`.                                   |
| Evolving relationships and revisable interpretations | `Notes` (`Dream`)                                                | Key (`1..4` segments), `≤ 200`-char summary, `≤ 16 KiB` body, up to `32` branch-checked `turnRefs`. Never gates conditions.                     |

## Dreaming: Verify → Enrich → Organize (`dream.ts`)

`Dream` runs off-stage on the `direct` route (`direct` vs `agent` set by `FrozenPlan.dream`). Given `<state>`, the `<notes count="…" complete="…">` directory, and fresh `<turns>`, it works in three moves without forcing premature certainty:

1. **Verify (full-read guard).** Read an existing note whole before rewriting it (`notes_read` in `agent` mode, or `<note_bodies>` in `direct` mode). `planDream` rejects any update to an existing key absent from `readNotes` (`"rewritten without reading it whole first"`), and `tool-budget.ts` refuses `> 16,384`-byte results with `result_too_large` so truncated reads never count as full reads. Keep a witness's claim distinct from observed fact, and cite both turns when a later scene reframes an earlier one.
2. **Enrich.** Keep what later scenes will need once these turns leave the window. Leave unresolved questions open; commit `{}` when nothing durable changed.
3. **Organize.** Merge duplicate subjects (`forget` old keys), put the current picture first, cross-link with `[[other/key]]`, and cite branch node IDs in `turnRefs` (retaining the newest `32` distinct references).

## Cadence, slicing, and concurrent edits

- **Wake triggers (when `offstage` and `dream` are open):**
  1. `16,000` fresh transcript tokens (`DREAM_AFTER_TOKENS`) since the branch's last `Turn.dreamt` mark;
  2. The oldest unprocessed prose turn leaving the next turn's active narrate window;
  3. A `boundary: true` passage node;
  4. A manual `dream` command (drains all pending slices through the target node even when automatic runs are closed).
     Failed automatic passes back off on that branch until `8,000` more fresh tokens or a `boundary: true` arrives.
- **Slicing:** Each pass takes the oldest contiguous unprocessed turns within `32,000` tokens (`MAX_DREAM_TOKENS`); a single turn above `32,000` travels alone and whole so nothing is skipped.
- **Landing:** `noteOps` and `dreamt: true` land on the slice's last covered node. `withoutTouched` preserves any key the player (`setNote` / `forgetNote`) or another write modified while the pass was in flight. Bodies live in SQLite as content-addressed SHA-256 blobs (`NoteText`).

## Dormancy and diagnosing missing recall

Check five conditions in order when a remembered detail fails to surface:

1. **Branch lineage:** `Notes` fold `noteOps` along `root → anchorNodeId`; sibling branches do not share post-fork notes.
2. **Dormancy rule:** A note enters `lookup` **only when at least one of its `turnRefs` lies outside the active narrate window**. While all cited turns remain inside the window, `narrate` already sees the original prose. Raising `routing.budget.ceiling` keeps more verbatim text and shrinks the dormant pool accordingly.
3. **Turn recall gate (`pre-turn.ts`):** Turns with player input consider unread `on_demand` lore/sections and dormant notes; inputless turns that told world facts (`logic.act` `narrative` or command `facts`) consider only `judge`-bearing lore and dormant notes; silent internal steps skip `lookup`.
4. **Peek vs delivery:** Small pools (`≤ 256` catalog units, `≤ 10,000` chars, `≤ 64` dormant notes) settle in one `DecisionModel` probability pass (`p > 0.5`, top 8 each). Larger pools or `agent` lookup inspect via `notes_read` / `lore_read`—which disclose nothing on their own—and must list chosen items in `commit({ deliver, recallNotes })`.
5. **Frozen replay:** `Turn.recalledNotes` records the `bodyHash` used on that turn. `retry`, `reword`, and `edit` reuse that snapshot; `swipe` or a new turn runs fresh `lookup`.
