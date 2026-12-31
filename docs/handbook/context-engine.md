---
title: Context Engine and Dreaming
description: Plane 0 verbatim evidence, deterministic working windows, and revisable Dream notes without mechanical overreach.
---

## Evidence, working window, and revisable readings

Human stories rely on ambiguity, unreliable testimony, and lines whose meaning shifts chapters later. Compressing dialogue into destructive rolling summaries erases the literal words; encoding relationships as `trust: 0..100` turns subtext into a scorecard.

The Context Engine keeps three planes distinct (after Obelisk's evidence separation and Anthropic's Dreaming loop):

1. **Plane 0 — Verbatim branch evidence (`StoryContextPort`).** The log preserves player lines, prose, and `<world_interlude>` facts verbatim—lies and misunderstandings included. `history_search` and `history_read` query `ancestors(anchorNodeId)` directly without rewriting the past, back to the last `boundary: reset` passage.
2. **Working window (`context.ts`, `projection.ts`).** Each turn reads a pure stride-aligned transcript slice (`128,000` default ceiling with a `32,768` story stride, clamped to at most half the ceiling; from `GET /budget`) plus delivered lore (`always`, `permanent`, `window`, `turn`). Turn-specific context lands at the tail rather than at numeric chat depths (`@D4`), preserving the historical prefix.
3. **Revisable notes and retired-window Chronicle (`Dream`).** Off-stage consolidation records both long-range thematic `Notes` (keyed markdown backed by `turnRefs`) and an optional chronological `Chronicle` (`Turn.chronicle`, plain-prose entries tied to `turnRefs` inside the dream slice). Once all turns cited by a chronicle entry exit the recent verbatim window (including across a `boundary: chapter` passage), it projects into Zone 2 `<chronicle>` ahead of the recent transcript within an `8,192`-token budget (`CHRONICLE_BUDGET_TOKENS`), stopping at the last `boundary: reset`. **Notes and Chronicle carry memory, never mechanical authority**: rules and locks belong in `Card.state` + `Card.logic`; human motives, debts, and open questions stay in `Notes`, `Chronicle`, and prose, leaving the player free to act against expectations.

## Choosing where a fact belongs

| Role in the story                                    | Mechanism                                                                          | Boundary                                                                                                                                                                                                         |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Immediate voice, rhythm, and active exchange         | Recent transcript (`Budget`)                                                       | Stride-aligned slice of `projectModelTranscript`; silent steps fold into `<world_interlude>`.                                                                                                                    |
| Exact wording of an earlier promise or clue          | `StoryContextPort` (`history_search` / `history_read`), handed on by `historyRefs` | Branch-isolated to `ancestors(anchorNodeId)` since the last `reset`, capped at `MAX_EVIDENCE_BYTES` (`32 KiB`).                                                                                                  |
| Observable world facts, inventory, chapter rules     | `Card.state` + `Card.logic` (`x-hidden`, `x-authority: "logic"`)                   | `x-hidden` hides from player and `narrate` (`record` still reads/writes); `x-authority: "logic"` restricts writes to `card.logic`.                                                                               |
| Authored world background and progressive secrets    | `Card.lore` (`summary`, `judge`, `unlock`, `offer`, `sections`)                    | `summary` describes catalog scope; `judge` supplies a semantic relevance question; `unlock` is deterministic access control.                                                                                     |
| Authored multi-act plot structure                    | `Card.storybook` (`knots` & `diverts`)                                             | Active knots project into `<storybook>` without spoilers; `when` settles in `0ms`, `cue` via `DecisionModel`.                                                                                                    |
| Evolving relationships and revisable interpretations | `Notes` (`Dream`)                                                                  | Key (`1..4` segments), `≤ 200`-char summary, `≤ 16 KiB` body, up to `32` branch-checked `turnRefs`. Never gates conditions.                                                                                      |
| Chronological continuity after turns exit the window | `Chronicle` (`Dream` → Zone 2 `<chronicle>`)                                       | Plain-prose entries on the dream anchor (`Turn.chronicle`), injected only once all cited `turnRefs` have left the active window, capped at `8,192` tokens, cleared on `boundary: reset`. Read-only in Inspector. |

## On-demand lore and retrieval

`lookup` decides which readable lore entries and dormant notes are useful for the current turn. With player input, `<input>` is the focus. When a previous scene exists, `<scene>` is supplied as nearby context for references and continuity. Details that ended in that scene do not become independent reasons to recall an entry. Inputless turns that introduce world facts consider only entries with a custom `judge`, together with dormant notes.

An on-demand entry has three separate controls:

- **`summary` describes the subject.** It appears in the catalog and is sent with the title as context for a relevance decision. It should identify the entry's subject, contents, or scope without requiring the body to be opened. It is not itself a trigger rule.
- **`judge` replaces the default relevance question.** It is one direct, affirmative yes/no question with an observable boundary, evaluated against the current input and recent scene. The entry's title and summary remain available while it is evaluated, and the criterion appears in the lookup catalog. A bare mention of a name does not bypass the question.
- **`unlock` controls deterministic access.** It decides whether the entry can be read at all. It is separate from semantic relevance, so a model cannot use a `judge` answer to open a locked entry.

For example, a setting entry might be described like this:

```yaml
- id: imperial-archive
  title: Imperial Archive
  summary: Records of provincial taxes, including the northern provinces and their exemptions.
  judge: Is the current exchange asking about, investigating, or relying on a provincial tax record?
  unlock: { all: [] }
  layers:
    - The northern provinces file harvest levies separately from port duties.
```

Here the summary helps identify the subject, the judge defines the relevance question, and `unlock` makes the record accessible. If `summary` is absent and no `judge` is supplied, the retrieval subject can include a short excerpt from the entry body as a fallback clue. The body itself remains available only through the normal read-and-deliver path.

Keep the subject and relevance test separate. A summary names the contents or scope; it does not instruct the model when to retrieve the entry. A judge tests one concrete fact about the current exchange.

| Field     | Better                                                       | Avoid                                                  |
| --------- | ------------------------------------------------------------ | ------------------------------------------------------ |
| `summary` | `Provincial tax offices, exemptions, and levy records.`      | `When the player asks about taxes, recall this entry.` |
| `judge`   | `Does the current exchange rely on a provincial tax record?` | `Is this lore relevant?`                               |

For multi-stage scenes, make the boundary explicit in the question. For example, `Is the keeper asking to verify the toll collected at the east gate today?` gives a concrete action, subject, place, and time. Avoid stacking unrelated tests into one judge.

Sections are separately addressable retrieval candidates. A section under a nonresident parent can be delivered only if the parent is accessible. If that parent has a `judge`, choosing the child also requires the parent question to hold. When the parent is already resident, the section can be considered on its own. These rules apply to both the quick decision pass and the deeper lookup pass.

## Quoting an earlier turn (`historyRefs`)

The chronicle says that a promise was made; it does not carry the words. When a turn has to answer the words themselves, `lookup` can hand the narrator the turn they were said in, so a `direct` narrator with no tools of its own still reads them.

1. **Only a loop asks for one.** When Worldkeeper's lookup runs as an `agent` with history tools, and some turn has left the window, its request shows the `<chronicle>` with the turns each entry cites, and its `commit` takes an optional `historyRefs`: node ids it found with `history_search` / `history_read` or saw in `<notes>` or `<chronicle>`. A `direct` lookup and the `DecisionModel` pass are never offered the field. A quick pass that settles the turn ends the lookup there, with no turn to quote.
2. **The host checks the ids and supplies the words.** An id off this branch, or from before the last `boundary: reset`, refuses the commit. A turn still inside the window, or one with no text, is passed over. At most `4` turns stand, oldest first. The model never writes the quotation: the text is read from the log.
3. **The node keeps ids only (`Turn.recalledHistory`).** The narrate request renders those turns into Zone 4 `<recalled_history>` (each `<turn id number>` with the player's line, what the world told, and the prose, never `input.note`) within `12 KiB` (`MAX_RECALLED_HISTORY_BYTES`). When they do not fit, short turns stay whole and long ones are cut to an even share and marked `truncated`.
4. **Inspector** lists the same passages under the turn's `input` line, each linked to the turn it came from. A companion theater is not handed them: it reads its own chapter and what the turn made public.

## Dreaming: Verify → Enrich → Organize → Chronicle (`dream.ts`)

Worldkeeper runs `Dream` off-stage using only visible narrative material (player spoken lines, `<world_interlude>`, and prose—never off-stage `input.note` or `Passage.note`, which its history tools leave out too). When every note body fits the evidence budget (32 KiB), it is shown them and answers in one request. Otherwise a model with tools reads what it needs in a loop, with or without a sandbox, and a model without tools first picks which notes to open. A plan's `dream: "agent"` allows the loop; each call records the form it ran in. Given `<state>`, the `<notes count="…" complete="…">` directory, and fresh `<turns>`, it works in four moves without forcing premature certainty:

1. **Verify (full-read guard).** Read an existing note whole before rewriting it (`notes_read` in `agent` mode, or `<note_bodies>` in `direct` mode). A read inside `code_run` does not count: the model may never see what the script read. `planDream` rejects any update to an existing key absent from `readNotes` (`"rewritten without reading it whole first"`), and `tool-budget.ts` refuses `> 16,384`-byte results with `result_too_large` so truncated reads never count as full reads. Keep a witness's claim distinct from observed fact, and cite both turns when a later scene reframes an earlier one.
2. **Enrich.** Keep what later scenes will need once these turns leave the window. Leave unresolved questions open; commit `{}` when nothing durable changed.
3. **Organize.** Merge duplicate subjects (`forget` old keys), put the current picture first, cross-link with `[[other/key]]`, and cite branch node IDs in `turnRefs` (retaining the newest `32` distinct references).
4. **Chronicle (optional).** In the same pass (zero extra model calls), emit plain-prose `chronicle` entries with `turnRefs` restricted to the current `<turns>` slice—recording the order of visible events and claims without merging them into verdicts, imitating the narrator's voice, or suggesting next beats. Chronicle validation is decoupled from note guards: valid chronicle entries still land on `slice.anchor` even when a note draft is refused, and note changes that all hold land even when an entry is.

## Cadence, slicing, and concurrent edits

- **Wake triggers (when `offstage` and `dream` are open):**
  1. `16,000` fresh transcript tokens (`DREAM_AFTER_TOKENS`) since the branch's last `Turn.dreamt` mark;
  2. The oldest unprocessed prose turn leaving the next turn's active narrate window;
  3. A `boundary: chapter` passage node, which closes the chapter before it (a `reset` node has nothing behind it to keep);
  4. A manual `dream` command (drains all pending slices through the target node even when automatic runs are closed).
     Failed automatic passes back off on that branch until `8,000` more fresh tokens or a `boundary: chapter` arrives.
- **Slicing:** Each pass takes the oldest contiguous unprocessed turns within `32,000` tokens (`MAX_DREAM_TOKENS`); a single turn above `32,000` travels alone and whole so nothing is skipped. A slice never spans a `reset`.
- **Landing:** `noteOps`, validated `chronicle` entries, and `dreamt: true` land on the slice's last covered node. `withoutTouched` preserves any key the player (`setNote` / `forgetNote`) or another write modified while the pass was in flight. Note bodies live in SQLite as content-addressed SHA-256 blobs (`NoteText`); chronicle entries live inline on the anchor node and are read-only in Inspector.
- **Zone 2 `<chronicle>` projection:** At narrate and Prompt Tree preview time, entries along `memoryEpoch` whose `turnRefs` have all exited the active verbatim window are packed newest-first into `8,192` tokens (`CHRONICLE_BUDGET_TOKENS`) and injected in chronological order as a standalone `user` reference message at the head of Zone 2 (after the `static` breakpoint, inside the `prefix` zone). Entries that still overlap the active window are withheld so the narrator never reads a summary of text already shown verbatim.

## Dormancy and diagnosing missing recall

Check five conditions in order when a remembered detail fails to surface:

1. **Branch lineage:** `Notes` fold `noteOps` along `root → anchorNodeId`, from the last `boundary: reset` passage when there is one (`handbook/runtime`); sibling branches do not share post-fork notes.
2. **Dormancy rule:** A note enters `lookup` **only when at least one of its `turnRefs` lies outside the active narrate window**. While all cited turns remain inside the window, `narrate` already sees the original prose. Raising the installation budget from `GET /budget` keeps more verbatim text and shrinks the dormant pool accordingly.
3. **Turn recall gate (`pre-turn.ts`):** Turns with player input consider unread `on_demand` lore/sections and dormant notes. Inputless turns that told world facts (`logic.act` `narrative` or command `facts`) consider `judge`-bearing lore and dormant notes; silent internal steps skip `lookup`. External tools granted to Worldkeeper keep `lookup` running when nothing local qualifies.
4. **Decision, inspection, and delivery:** A native `DecisionModel` may evaluate the readable candidate set when it fits the separate decision-request budget. The catalog display budget controls only how much of the directory is shown in the slow path. An uncertain quick decision can escalate to lookup; `notes_read` / `lore_read` are read-only probes, and selected items are delivered only at final commit. `direct` and `agent` execution remain the frozen pipeline choice.
5. **Frozen replay:** `Turn.recalledNotes` records the `bodyHash` used on that turn. `retry`, `reword`, and `edit` reuse that snapshot; `swipe` or a new turn runs fresh `lookup`. `Turn.externalEvidence` and `Turn.recalledHistory` are reused the same way.
