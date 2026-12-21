---
title: Turn pipeline and orthogonal execution
description: Architectural laws, FrozenPlan algebra, Direct vs Agent execution over StageView, causal replay, and deterministic transcript cuts.
---

## Architectural thesis: orthogonal execution over a deterministic world

Effect Tavern separates world determinism from model execution. Early roleplay harnesses fused fixed turn loops, heuristic prompt mutators, and ad-hoc tool workarounds into monolithic presets. Effect Tavern decomposes every narrative operation into six atomic, surface-isomorphic capabilities—`lookup`, `narrate`, `polish`, `record`, `theater`, and `dream`—consumed identically across Web GUI, MyGo desktop/mobile WebView, headless CLI, `@effect-tavern/sdk`, and MCP.

Across all six capabilities, control topology (`direct` vs `agent`) is strictly orthogonal to domain semantics:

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

Four deterministic laws govern every run:

1. **Plan governs control (`PipelinePolicy → FrozenPlan`).** Policy layers resolve once into an immutable `FrozenPlan` before any model runs. `direct` assigns fixed request topology to the harness (`PromptCompiler` + writing pack + connection `Hat`). `agent` grants the model bounded multi-step autonomy inside `runToolLoop` without a `Hat`. Zero implicit heuristics promote `direct` to `agent`.
2. **View governs observation (`StageView`).** Every agent probe—whether native `Flat Tools` or optional sandboxed `QuickJS` (`code_run`)—reads from one startup-frozen, read-only `StageView`. The view is bounded by `anchorNodeId`, strips `x-hidden` state where required, and freezes unlocked lore at stage entry. Standalone SDK calls mount probes strictly for supplied data dimensions, never fabricating empty shells or reading external stores implicitly.
3. **Contract governs delivery (`Domain Validation → Domain Output`).** `direct` and `agent` share identical output schemas and domain validators. `lookup` exclusively commits lore deliveries, disclosures, and recalled notes; `narrate` is strictly peek-only and streams prose; `record` exclusively settles descriptive state and events; `polish` splices flagged prose targets; `theater` emits non-causal side products; `dream` consolidates revisable notes.
4. **Log tree governs truth (`Turn` vs `Call.trace`).** Only validated `Domain Output` lands on causal `Turn` nodes. Intermediate agent probes, reasoning blocks, and tool calls remain in `Call.trace` (a rolling 200-node diagnostic window) and never leak into `projectModelTranscript`.

## Plan algebra and two-pass freeze (`plan.ts`)

Each executable stage configures `StageSwitch` (`false | "direct" | "agent"`; legacy JSON `true` decodes to `"direct"`), freezing into `FrozenStageState` (`"off" | "direct" | "agent"`). All stages default to `"direct"`; `offstage` is a boolean gate (`true` by default) controlling background model work (`dream` and motifs).

Once pre-turn `logic.act` and pure `when` storybook diverts settle, `resolvePlan` freezes the plan in two passes:

1. **Intent pass (`story` positive modes `> command > knots > card > default`).** Active `storybook` knots merge first (`mergeKnotPolicies`, ordered by `KnotId`): if two simultaneously active knots declare different values for the same stage, the turn rejects immediately with `PolicyConflict` even when a higher layer would override them. Each stage then resolves to its highest-priority declaration and checks its ground:
   - `narrate` requires no supplied command prose.
   - `lookup` defaults on only when `narrate` is active (`unasked` otherwise, unless explicitly declared).
   - `polish` requires `narrate` or caller-supplied prose (never rewrites player-owned prose; `unasked` on caller prose unless explicitly declared).
   - `record` and `theater` require an established scene (narrated prose, supplied prose, or explicit command `facts`).
   - `dream` requires `offstage: true`.
     An unmet stage freezes to `"off"` (`from: "unmet"`), or rejects the turn if `command.stages` explicitly requested it and `story` did not close it.
2. **Outer clamp (`closedBy`).** `story.policy` values of `false` apply last: they only close stages and re-evaluate downstream ground (closing `narrate` without supplied prose or `facts` closes `polish`, `record`, and `theater`; closing `offstage` closes `dream`; closing `record` leaves `theater` intact).

## Turn spine and `StageView` tool matrix

A turn executes in causal order: pre-turn `logic.act` and pure `when` diverts → plan freeze and pending-node save (locking action seeds and rolls before any model call) → `lookup` → `narrate` → `polish` → parallel `record ∥ theater` (followed by pure `when` and semantic `cue` storybook diverts) → first-match non-reentrant `passages` → asynchronous background `dream` and motifs.

In `agent` mode, `stageTools` projects a fixed key-ordered subset of `StageView` readers (preserving provider KV prefix caches across steps; the final budget step locks probes via closing instructions rather than mutating tool schemas):

| Stage     | Native `StageView` probes                                                                                                            | Optional `code_run`                      | Terminal contract                                                                                                                                                     |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lookup`  | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_read`, `state_diff`                                             | Read-only inspection                     | `commit({ deliver: ResourceId[], recallNotes?: string[] })`. `lore_read` peeks up to 8 IDs without disclosure; only `commit` delivers.                                |
| `narrate` | `lore_catalog`, `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read`, `state_diff` | Never mounted                            | Streaming `deliver({ text })` via `narrativeDecoder()`. Retains card `fiction` and writing pack; bypasses `Hat`; strictly peek-only.                                  |
| `polish`  | `lore_read`, `history_recent`, `polish_scan`                                                                                         | Never mounted                            | `commit` replacements keyed by flagged target ID, spliced outside dialogue.                                                                                           |
| `record`  | `history_recent`, `notes_read`, `state_read`, `state_diff`, `state_validate`                                                         | `{ kind: "inspect" \| "commit", value }` | `commit` sparse state draft + events (or full validated `{ state, events }` return from `code_run`), normalized via `logic.normalize` and stored as RFC 6902 patches. |
| `theater` | `lore_search`, `lore_read`, `history_search`, `history_read`, `notes_list`, `notes_read`, `state_read`                               | Never mounted                            | `commit` side-product value keyed by product ID (`Turn.theaters`).                                                                                                    |
| `dream`   | `history_search`, `history_read`, `notes_read`, `state_diff`                                                                         | Read-only inspection                     | `commit({ notes?, forget? })`. Every existing note key being rewritten must be read whole without truncation in this run first.                                       |

Free-form assistant text never settles an agent stage. Any single tool result exceeding `maxToolResultBytes` (`16,384` UTF-8 bytes) returns `{ ok: false, code: "result_too_large" }` rather than truncating silently—preserving `dream`'s full-read integrity guard. Stopping a turn aborts and drains the active stream, retaining any valid prefix already decoded through `deliver({ text })` as `proseStatus: "stopped"`.

## Causal replay and branching matrix

| Operation                | Tree target                                | Preserved causal facts                                                                                           | Recomputed from                                                                   |
| ------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `retry` (narrate)        | In-place on failed/stopped unnarrated leaf | `pre` action/roll, `lookup` deliveries/recall, `direction`, and `frozenPlan` (clamped by current `story: false`) | `narrate`                                                                         |
| `reword`                 | New sibling under parent                   | `pre` action/roll and `lookup` deliveries/recall (optional new `note`)                                           | Fresh `frozenPlan` under current policy, then `narrate`                           |
| `swipe`                  | New sibling under parent                   | Original turn input                                                                                              | Fresh node seed → `logic.act` → `lookup` → `narrate`                              |
| `edit`                   | New sibling under parent                   | `pre` action/roll and `lookup` deliveries/recall                                                                 | Settlement (`record` / `theater`) over player-supplied prose (never polished)     |
| `runStage` / `skipStage` | In-place amendment on landed node          | Existing prose, `pre`, and post-settlement `amendments`                                                          | Re-runs or skips a failed `record` or `passage`; descendants refold automatically |

## Transcript `Budget` vs prefix cache

`routing.budget.ceiling` bounds recent transcript tokens (`64,000` app default; `null` for unbounded; standalone runtime/SDK calls have no implicit default). `resolveDeterministicWindow` is a pure, stateless function of `(branchPath, ceiling)` over `projectModelTranscript` (where consecutive prose-less steps collapse into one `<world_interlude>` of creator-authored `narrative` / `facts` lines).

- **Stride stability:** Cuts snap to deterministic `8,192`-token path marks (falling back to the exact exchange boundary only when the mark would retain less than half the ceiling), never splitting a turn or interlude. Between stride jumps, the historical message prefix remains byte-identical turn after turn.
- **Orthogonal to caching:** `Budget` determines **what the model reads** (and governs `window` lore residency and note dormancy in `handbook/context-engine`). Provider prefix caching (`handbook/models-and-hats`) determines **what reading that prefix costs**; cache expiry never shifts the window cut.

## Passage `boundary: true` reset matrix

| Dimension                                                          | Effect at `boundary: true` transition node                                                                                  |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `projectModelTranscript` & `lookup` prior scene                    | Starts a new transcript epoch at the transition node                                                                        |
| `residency: "window"` lore deliveries                              | Evicted across the boundary (`permanent` survives; `turn` expires every turn)                                               |
| World `state`, `derived`, `lore` unlock floors, `StoryContextPort` | Continue folding across the full root-to-head branch; all prior turns remain searchable                                     |
| Branch `Notes`                                                     | Retained; any note citing pre-boundary turns becomes dormant and eligible for `lookup` recall                               |
| Automatic `Dream`                                                  | Triggers an immediate consolidation check regardless of the `16,000`-token threshold (when `offstage` and `dream` are open) |
