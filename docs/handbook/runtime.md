---
title: Turn pipeline and orthogonal execution
description: FrozenPlan precedence, Direct vs Agent execution over StageView, causal replay, and deterministic transcript cuts.
---

## Deterministic world, free prose

Code holds the world steady so language can stay human. Effect Tavern keeps mechanical truth—state folds, branch lineage, token cuts, tool budgets—strictly deterministic, and stays out of what belongs to the writer and player: voice, subtext, pacing, and agency. The harness never scrapes prose with regex, never silently promotes execution modes behind the author's back, and never rewrites the player's own words.

Every narrative step decomposes into six atomic capabilities—`lookup`, `narrate`, `polish`, `record`, `theater`, and `dream`—consumed identically across the Web GUI, MyGo app, headless CLI, `@effect-tavern/sdk`, and MCP. Across all six, control topology (`direct` vs `agent`) is orthogonal to domain contract:

```text
          PipelinePolicy
                │
                ▼
            FrozenPlan
                │
                ▼
            Capability
                │
       ┌────────┴────────┐
     Direct            Agent
     │                   │
     │              runToolLoop
     │                   │
     │            ┌──────┴──────┐
     │        Flat Tools     QuickJS
     │            └──────┬──────┘
     │                   │
     │               StageView
     └──────────┬────────┘
                │
         Domain Validation
                │
                ▼
           Domain Output
```

Four rules hold across every run:

1. **Plan governs control (`PipelinePolicy → FrozenPlan`).** Policy switches decide which stages run. Each role's work contract and available tools determine how the stage completes. The turn records that choice before its first model call.
2. **View governs observation (`StageView`).** Both native `Flat Tools` and optional `QuickJS` (`code_run`) read from one startup-frozen, read-only `StageView`, bounded by `anchorNodeId`, with `x-hidden` fields projected out for narration and unlocked lore frozen at stage entry. Standalone SDK calls mount probes only for supplied inputs—never empty shells or implicit store connections.
3. **Contract governs delivery (`Domain Validation → Domain Output`).** `direct` and `agent` settle through the same validator into the same output shape. `lookup` commits lore deliveries, disclosures, and recalled notes; `narrate` is peek-only and streams prose; `record` extracts descriptive state and events; `polish` splices flagged passages; `theater` writes non-causal side products; `dream` consolidates revisable notes.
4. **Log tree governs truth (`Turn` vs `Call.trace`).** Only validated `Domain Output` lands on causal `Turn` nodes. Intermediate probes, reasoning, and tool steps stay in `Call.trace` (a 200-node diagnostic window) and never enter `projectModelTranscript`.

## Plan precedence (`plan.ts`)

Each stage accepts only a boolean. Omit the key to inherit, use `true` to enable it or `false` to close it. Only the frozen history records `"off" | "direct" | "agent"`. A retry keeps the shape it originally ran with, except that a JSON stage whose model has lost tools since is asked for in one request. A stage run by hand while its automatic run is off takes the shape its role has now. `offstage` gates background model calls (dream and motifs).

Worldkeeper can use tools for lookup and record. With no state to record, the stage makes zero requests. Otherwise a tools-capable model gets up to three steps and can commit immediately. A model without tools submits one structured answer. Both paths see the same visible state and pass the same checks. Narrator defaults to direct prose. Its tool loop is a role setting and has no one-request form: on a model without tools, a turn that would narrate is refused before its lookup (preview: `agent_needs_tools`). A turn that writes no prose of its own, such as a logic step or supplied prose, goes through.

After pre-turn `logic.act` and pure `when` storybook diverts settle, `resolvePlan` takes each stage from the first layer that declares it, in the order command, knots, card, default. Active `storybook` knots merge first (`mergeKnotPolicies`, ordered by `KnotId`): two active knots disagreeing on the same stage reject the turn with `PolicyConflict`, even when the command overrides that stage. Each stage then checks whether its ground holds:

- `narrate`: no prose supplied by the command.
- `lookup`: defaults on only when `narrate` runs (`unasked` otherwise, unless explicitly declared).
- `polish`: narrated prose, or caller-supplied prose when explicitly declared; player-authored prose is never polished.
- `record` and `theater`: an established scene (narrated prose, supplied prose, or explicit command `facts`).
- `dream`: `offstage: true`.

An unmet stage turns `"off"` (`from: "unmet"`), or rejects the turn if `command.stages` explicitly requested it.

Which stages run is the card's to declare; a story has no layer here. What a story owns is its `choices` (`story-choices.ts`): persona, names, writing pack, palette, the mode of each output (`auto`, `manual` or `off`), and the narrator's model and hat. `POST /stories` snapshots them from the library's defaults under an optional `choices` draft. `PATCH /stories/:id` changes them: palette and outputs key by key, and another pack brings its own of both while the card's outputs stay as set. Each run freezes the choices it starts with, so a change made meanwhile is read by the next. Editing a pack, a card's outputs or the Narrator role never rewrites a story's choices.

## Turn order and `StageView` tools

A turn runs in order: pre-turn `logic.act` and pure `when` diverts → plan freeze and pending-node write (locking action seeds before any model call) → `lookup` → `narrate` → `polish` → parallel `record ∥ theater` (then `when` and `cue` diverts, then the theaters with `inputPhase: "postState"`) → first-match non-reentrant `passages` → background `dream` and motifs. What the background writes moves `contentRevision`, not `revision` (`GET /stories`): `GET /nodes?since=<contentRevision>` answers with the nodes written after it, and with all of them when the count is from before this host opened. A theater's call records its phase in `asks[].inputPhase`.

In a tool loop, the task exposes a fixed key-ordered reader set across steps, restricted by the same grants as QuickJS, so provider prefix caches hold (the final budget step closes probes via prompt instruction rather than mutating tool definitions):

| Stage     | Native `StageView` probes                                                                                                            | Optional `code_run`                      | Terminal call                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookup`  | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_read`, `state_diff`                                             | Read-only inspection                     | `commit({ deliver: ResourceId[], recallNotes?: string[], external?: string[], historyRefs?: number[] })`, `external` only with granted external tools. `lore_read` peeks up to 8 IDs without disclosure. |
| `narrate` | `lore_catalog`, `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read`, `state_diff` | Absent                                   | Streaming `deliver({ text })` via `narrativeDecoder()`. Keeps card `fiction` and writing pack; projects compatible Hat slots; peek-only.                                                                 |
| `polish`  | `lore_read`, `history_recent`, `polish_scan`                                                                                         | Absent                                   | `commit` replacements keyed by target ID, spliced outside dialogue.                                                                                                                                      |
| `record`  | `history_recent`, `notes_read`, `state_read`, `state_diff`, `state_validate`                                                         | `{ kind: "inspect" \| "commit", value }` | `commit` sparse state draft + events (or `{ state, events }` from `code_run`), checked by `logic.normalize` and stored as RFC 6902 patches.                                                              |
| `theater` | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read` (`postState` only)            | Absent                                   | `commit` side product keyed by product ID (`Turn.theaters`).                                                                                                                                             |
| `dream`   | `history_search`, `history_read`, `notes_read`, `state_diff`                                                                         | Read-only inspection                     | `commit({ notes?, forget?, chronicle? })`. Every rewritten existing key must be read whole with `notes_read` in this run first.                                                                          |

Plain assistant text never settles an agent stage. Tool outputs exceeding `maxToolResultBytes` (`16,384` UTF-8 bytes) return `{ ok: false, code: "result_too_large" }` instead of truncating silently, keeping `dream`'s full-read guard intact. Stopping a turn aborts and drains the stream, keeping any valid prose prefix already decoded from `deliver({ text })` as `proseStatus: "stopped"`.

`lore_search` and `host.lore.search(query, limit?)` return `{ hits, matched, truncated }`. `matched` counts all readable entries matching the query before the limit (default 8, maximum 16). Multiple matching sections of one entry count once. When `matched > hits.length`, `truncated` is true. Narrow a broad query or raise the limit to see more hits.

Partial catalogs show how many suggested entries, entries with a judge, and input matches are visible out of each group's total. An entry listed once counts toward every group it belongs to. A complete set of literal matches can still leave other entries to explore.

## Replay and branching

| Operation                | Target                                     | Kept from the turn                                              | Re-runs from                                                   |
| ------------------------ | ------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------- |
| `retry` (narrate)        | In-place on failed/stopped unnarrated leaf | `pre` action/roll, `lookup` snapshot, `direction`, `frozenPlan` | `narrate`                                                      |
| `reword`                 | New sibling                                | `pre` action/roll and `lookup` snapshot (optional new `note`)   | Fresh `frozenPlan` under current policy, then `narrate`        |
| `swipe`                  | New sibling                                | Original turn input                                             | Fresh node seed → `logic.act` → `lookup` → `narrate`           |
| `edit`                   | New sibling                                | `pre` action/roll and `lookup` snapshot                         | Settlement (`record` / `theater`) over the player's prose      |
| `showPolished`           | In-place on landed node                    | Everything, both takes of the prose included                    | Nothing; later turns read the take shown                       |
| `runStage` / `skipStage` | In-place on landed node                    | Prose, `pre`, and later `amendments`                            | Failed `record` or `passage`; descendants refold automatically |

## Transcript `Budget` vs prefix cache

The independent installation budget (`GET /budget`, field `ceiling`) bounds recent transcript tokens (`128,000` app default; `null` for unbounded; standalone runtime/SDK calls carry no default). `resolveDeterministicWindow` is a pure function of `(branchPath, ceiling)` over `projectModelTranscript` (folding consecutive prose-less steps into one `<world_interlude>` of creator-written `narrative` / `facts` lines).

- Cuts land on fixed path marks (`32,768`-token stride for stories, `8,192` for free chats, clamped to at most half the ceiling so small ceilings never degenerate to per-turn cuts), never splitting a turn or interlude. Between stride jumps, the message prefix stays byte-identical.
- `Budget` decides **what the model reads** (and drives `window` residency and note dormancy in `handbook/context-engine`). Provider prefix caching (`handbook/models-and-hats`) decides **what reading it costs** and never moves the cut.

### A free chat's earlier turns

A free chat has no ceiling until its player sets one. Under one, what it says of the turns outside the window is a record that `builtin:sweep`'s `observe` keeps beside the conversation, in both modes:

- It starts after a run once `16,000` tokens are unread, or once the oldest unread turn has left the window. One request reads whole turns, up to `32,000` tokens, without the model's reasoning and with tool arguments and results cut short. A turn too large for that is shortened evenly.
- What it writes stands on the last turn it read (`ChatTurn.observation`), from that branch's own past alone, so a fork never learns what another branch said. An empty text means those turns were read and nothing needed keeping.
- `chatRequest` sends the newest records whose turns have all left the window, up to `4,096` tokens, as one `<observations>` message between the head and the past. The record never moves the cut, and its bytes are part of `thinkingPrefix`: signed reasoning written before it changed stays behind.
- A run keeps the request it left with, a question answered after a restart included. A record finished meanwhile is read from the next turn on.

## Passage `boundary`: `chapter` and `reset`

A `chapter` closes the recent transcript, and the story remembers what came before. A `reset` closes the memory with it (a time loop, a new life): what the card keeps on purpose is all that crosses. `epoch.ts` holds both views, `transcriptEpoch` (since the last boundary of either kind) and `memoryEpoch` (since the last `reset`). Both already count on the transition node itself, while it is being written.

| Scope                                                                             | `boundary: chapter`                                                                           | `boundary: reset`                                                                |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `projectModelTranscript`, `lookup` prior scene, motifs, what a `theater` may read | Start again at the transition node                                                            | Start again at the transition node                                               |
| `residency: "window"` lore                                                        | Evicted (`permanent` stays; `turn` expires each turn)                                         | Evicted (`permanent` stays; `turn` expires each turn)                            |
| World `state`, `derived`, `lore` unlock floors                                    | Keep folding across the full branch                                                           | Keep folding across the full branch                                              |
| Branch `Notes`                                                                    | Kept; notes citing earlier turns turn dormant and become recallable                           | None carried over, not even as dormant; a key written again starts afresh        |
| History probes (`history_*`, `host.history.*`)                                    | Earlier turns stay readable                                                                   | Earlier turns are refused and never found                                        |
| `state_diff`, `host.state.diff`                                                   | Any earlier turn on the branch                                                                | From the state the transition node opened on; an earlier turn is refused         |
| Automatic `Dream`                                                                 | Checked at once, whatever the `16,000`-token threshold (when `offstage` and `dream` are open) | Counts from the transition node; turns left unkept before it never enter a slice |

An earlier node opened in the Inspector still shows the notes in force there.
