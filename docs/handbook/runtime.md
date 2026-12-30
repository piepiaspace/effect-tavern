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

1. **Plan governs control (`PipelinePolicy → FrozenPlan`).** Policy switches decide which stages run. Each role's work contract and available tools determine how the stage completes. The turn records that choice before its first model call, with the form of each theater whose `agentRef` names a role of its own (`products`).
2. **View governs observation (`StageView`).** Both native `Flat Tools` and optional `QuickJS` (`code_run`) read from one startup-frozen, read-only `StageView`, bounded by `anchorNodeId`, with `x-hidden` fields projected out for narration and unlocked lore frozen at stage entry. Standalone SDK calls mount probes only for supplied inputs—never empty shells or implicit store connections.
3. **Contract governs delivery (`Domain Validation → Domain Output`).** `direct` and `agent` settle through the same validator into the same output shape. `lookup` commits lore deliveries, disclosures, and recalled notes; `narrate` is peek-only and streams prose; `record` extracts descriptive state and events; `polish` splices flagged passages; `theater` writes non-causal side products; `dream` consolidates revisable notes.
4. **Log tree governs truth (`Turn` vs `Call.trace`).** Only validated `Domain Output` lands on causal `Turn` nodes. Intermediate probes, reasoning, and tool steps stay in `Call.trace` (a 200-node diagnostic window) and never enter `projectModelTranscript`.

## Plan precedence and two-pass freeze (`plan.ts`)

Each stage accepts only a boolean. Omit the key to inherit, use `true` to enable it or `false` to close it. Only the frozen history records `"off" | "direct" | "agent"`. A retry keeps the shape it originally ran with, except that a JSON stage whose model has lost tools since is asked for in one request. A stage run by hand while its automatic run is off takes the shape its role has now. `offstage` gates background model calls (dream and motifs).

Worldkeeper can use tools for lookup and record. With no state to record, the stage makes zero requests. Otherwise a tools-capable model gets up to three steps and can commit immediately. A model without tools submits one structured answer. Both paths see the same visible state and pass the same checks. Narrator defaults to direct prose. Its tool loop is a role setting and has no one-request form: on a model without tools, a turn that would narrate is refused before its lookup (preview: `agent_needs_tools`). A turn that writes no prose of its own, such as a logic step or supplied prose, goes through.

After pre-turn `logic.act` and pure `when` storybook diverts settle, `resolvePlan` runs two passes:

1. **Intent pass (`story` enabled switches `> command > knots > card > default`).** Active `storybook` knots merge first (`mergeKnotPolicies`, ordered by `KnotId`): two active knots disagreeing on the same stage reject the turn with `PolicyConflict`, even when a higher layer overrides that stage. Each stage then checks whether its ground holds:
   - `narrate`: no prose supplied by the command.
   - `lookup`: defaults on only when `narrate` runs (`unasked` otherwise, unless explicitly declared).
   - `polish`: narrated prose, or caller-supplied prose when explicitly declared; player-authored prose is never polished.
   - `record` and `theater`: an established scene (narrated prose, supplied prose, or explicit command `facts`).
   - `dream`: `offstage: true`.
     An unmet stage turns `"off"` (`from: "unmet"`), or rejects the turn if `command.stages` explicitly requested it and `story` did not close it.
2. **Outer clamp (`closedBy`).** `story.policy` values of `false` apply last: they only close stages and re-check dependent ground (closing `narrate` without supplied prose or `facts` closes `polish`, `record`, and `theater`; closing `offstage` closes `dream`; closing `record` leaves `theater` open).

## Turn order and `StageView` tools

A turn runs in order: pre-turn `logic.act` and pure `when` diverts → plan freeze and pending-node write (locking action seeds before any model call) → `lookup` → `narrate` → `polish` → parallel `record ∥ theater` (then `when` and `cue` diverts, then the theaters with `inputPhase: "postState"`) → first-match non-reentrant `passages` → background `dream`, motifs and media companions. A media companion (`pipeline/stages/media.ts`) commits `{ illustrations?, audio? }` onto its own node as `Turn.generatedMedia`, holds no turn back and moves no `revision`. What the background writes moves `contentRevision` instead (`GET /stories`): `GET /nodes?since=<contentRevision>` answers with the nodes written after it, and with all of them when the count is from before this host opened. A run of the story's own that fails is a `mediaFailures` entry there (`node`, `agent`, `failure`, `callSeq`) until another is begun in its place. A theater's call records its phase in `asks[].inputPhase`.

In a tool loop, the task exposes a fixed key-ordered reader set across steps, restricted by the same grants as QuickJS, so provider prefix caches hold (the final budget step closes probes via prompt instruction rather than mutating tool definitions):

| Stage     | Native `StageView` probes                                                                                                            | Optional `code_run`                      | Terminal call                                                                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookup`  | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_read`, `state_diff`                                             | Read-only inspection                     | `commit({ deliver: ResourceId[], recallNotes?: string[], external?: string[] })`, `external` only with granted external tools. `lore_read` peeks up to 8 IDs without disclosure. |
| `narrate` | `lore_catalog`, `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read`, `state_diff` | Absent                                   | Streaming `deliver({ text })` via `narrativeDecoder()`. Keeps card `fiction` and writing pack; projects compatible Hat slots; peek-only.                                         |
| `polish`  | `lore_read`, `history_recent`, `polish_scan`                                                                                         | Absent                                   | `commit` replacements keyed by target ID, spliced outside dialogue.                                                                                                              |
| `record`  | `history_recent`, `notes_read`, `state_read`, `state_diff`, `state_validate`                                                         | `{ kind: "inspect" \| "commit", value }` | `commit` sparse state draft + events (or `{ state, events }` from `code_run`), checked by `logic.normalize` and stored as RFC 6902 patches.                                      |
| `theater` | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read` (`postState` only)            | Absent                                   | `commit` side product keyed by product ID (`Turn.theaters`).                                                                                                                     |
| `dream`   | `history_search`, `history_read`, `notes_read`, `state_diff`                                                                         | Read-only inspection                     | `commit({ notes?, forget? })`. Every rewritten existing key must be read whole with `notes_read` in this run first.                                                              |

Plain assistant text never settles an agent stage. Tool outputs exceeding `maxToolResultBytes` (`16,384` UTF-8 bytes) return `{ ok: false, code: "result_too_large" }` instead of truncating silently, keeping `dream`'s full-read guard intact. Stopping a turn aborts and drains the stream, keeping any valid prose prefix already decoded from `deliver({ text })` as `proseStatus: "stopped"`.

`lore_search` and `host.lore.search(query, limit?)` return `{ hits, matched, truncated }`. `matched` counts all readable entries matching the query before the limit (default 8, maximum 16). Multiple matching sections of one entry count once. When `matched > hits.length`, `truncated` is true. Narrow a broad query or raise the limit to see more hits.

Partial catalogs show how many suggested entries, entries with a judge, and input matches are visible out of each group's total. An entry listed once counts toward every group it belongs to. A complete set of literal matches can still leave other entries to explore.

## Replay and branching

| Operation                | Target                                     | Kept from the turn                                                                                  | Re-runs from                                                   |
| ------------------------ | ------------------------------------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `retry` (narrate)        | In-place on failed/stopped unnarrated leaf | `pre` action/roll, `lookup` snapshot, `direction`, `frozenPlan` (clamped by current `story: false`) | `narrate`                                                      |
| `reword`                 | New sibling                                | `pre` action/roll and `lookup` snapshot (optional new `note`)                                       | Fresh `frozenPlan` under current policy, then `narrate`        |
| `swipe`                  | New sibling                                | Original turn input                                                                                 | Fresh node seed → `logic.act` → `lookup` → `narrate`           |
| `edit`                   | New sibling                                | `pre` action/roll and `lookup` snapshot                                                             | Settlement (`record` / `theater`) over the player's prose      |
| `showPolished`           | In-place on landed node                    | Everything, both takes of the prose included                                                        | Nothing; later turns read the take shown                       |
| `runStage` / `skipStage` | In-place on landed node                    | Prose, `pre`, and later `amendments`                                                                | Failed `record` or `passage`; descendants refold automatically |

## Transcript `Budget` vs prefix cache

The independent installation budget (`GET /budget`, field `ceiling`) bounds recent transcript tokens (`64,000` app default; `null` for unbounded; standalone runtime/SDK calls carry no default). `resolveDeterministicWindow` is a pure function of `(branchPath, ceiling)` over `projectModelTranscript` (folding consecutive prose-less steps into one `<world_interlude>` of creator-written `narrative` / `facts` lines).

- Cuts land on fixed `8,192`-token path marks (falling back to the exact exchange cut only when the mark would retain under half the ceiling), never splitting a turn or interlude. Between stride jumps, the message prefix stays byte-identical.
- `Budget` decides **what the model reads** (and drives `window` residency and note dormancy in `handbook/context-engine`). Provider prefix caching (`handbook/models-and-hats`) decides **what reading it costs** and never moves the cut.

## Passage `boundary: true` resets

| Scope                                                              | At a `boundary: true` transition node                                                              |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `projectModelTranscript` & `lookup` prior scene                    | Opens a new transcript epoch at the transition node                                                |
| `residency: "window"` lore                                         | Evicted (`permanent` stays; `turn` expires each turn)                                              |
| World `state`, `derived`, `lore` unlock floors, `StoryContextPort` | Keep folding across the full branch; earlier turns stay searchable                                 |
| Branch `Notes`                                                     | Kept; notes citing pre-boundary turns turn dormant and become recallable                           |
| Automatic `Dream`                                                  | Triggers a check regardless of the `16,000`-token threshold (when `offstage` and `dream` are open) |
