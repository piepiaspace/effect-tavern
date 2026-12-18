---- MODULE PendingTurn ----
EXTENDS Naturals, FiniteSets

(*
  Model-checks the turn lifecycle (#348): the verdict (pre-logic) and the frozen plan commit as a "pending" node before
  any model call, then lookup/narrate fill it. A process crash may strike at any
  point; a restart turns an orphan pending node into "failed". Retry (runStage narrate) reuses the node's pre, reword
  copies it onto a sibling, swipe rolls a new one. Stop (halted or withdrawn) is addressed by runId and may arrive late.
  Act / setField (amendments) may be sent while a turn runs.

  Run:
    everystate -workers auto packages/server/spec/PendingTurn.tla
    everystate -workers auto -config packages/server/spec/PendingTurnBroken.cfg packages/server/spec/PendingTurn.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/story-turn.ts                : start (one run per story: any action but a skip answers Busy
                                                        while one runs) -> StartAdvance/Swipe/Reword/Retry, Amend's
                                                        guard; stop (halted once the log's next id moved, withdrawn
                                                        before; named by runId) -> StopArrive; end -> Release
  - packages/runtime/src/pipeline/stages/narration.ts : pend (pre-logic under actSeed(log.next, 1), pure diverts,
                                                        knots, plan, then one uninterruptible write that reads the
                                                        Stop) -> StartRolled, Divert, Freeze, Commit; fill (lookup,
                                                        its snapshot written onto the node as it settles, then
                                                        narrate, the prose and final status written on every exit)
                                                        -> StartNarrate, FirstProse, Land, NarrateFail, Halt; retry
                                                        (runStage narrate on a failed or prose-less stopped leaf, its
                                                        stored pre and plan, and its lookup when stages.lookup says
                                                        it settled) -> StartRetry
  - packages/runtime/src/pipeline/plans.ts            : planOf (the knots' policies merged, a conflict refused) -> Freeze
  - packages/runtime/src/pipeline/run.ts              : after (post stages) -> Post; swipe, reword -> StartSwipe/Reword
  - packages/runtime/src/pipeline/story.ts            : storyLog (opening a story turns every pending node failed in
                                                        one store write) -> Restart
  - packages/runtime/src/session.ts                   : setField, amendAct -> Amend
  Assumption: one live holder per story. Restart stands for "the story opens with no run of its own"; the sweep is
  only safe when the story store gives a story to one holder at a time: the contract session.ts `Store` and
  memory-store.ts `MemoryStorePort` state (the SQLite store keeps it: one process owns its file).

  Constants (TRUE is the design rule; the Broken cfg turns every rule off):
  - CheckBeforeCommit : the knot conflict check and plan freeze precede the pending commit
  - CommitEarly       : the node commits before lookup/narrate (FALSE: it lands at the end, as before #348)
  - CommitChecksStop  : the pending commit is skipped once the run's signal is stopped (a withdrawn run's fiber
                        is interrupted asynchronously and may still reach the commit)
  - SweepOnRestart    : opening a story turns every "pending" node into "failed"
  - RetryReusesPre    : runStage(node, "narrate") narrates on the node's stored pre and seed
  - HaltKeepsStory    : a halted run holds the story (busy) until its fiber ends, so nothing else writes its node
  - StopCarriesRunId  : a stop names the run it means and is ignored by any other
  - AmendBusy         : act / setField answer Busy while a run is in flight (the prose in flight describes the
                        state the run froze; a run's writes may then rebuild its node whole)
  - RetryNeedsLeaf    : an in-place narrate retry is refused on a node that has children

  Bounds: MaxRuns = 3 (each start draws a run id; its verdict id is its run id), MaxNodes = 3, MaxAmend = 1.
  Left out: theaters, polish, the storybook's post-turn cue diverts (they cannot reroll pre), background commits
  (BackgroundCommit.tla), subscribers and skips (TurnLifecycle.tla), passages (a passage's node is written as any
  turn's, and that one write commits its parent's passage, so no skip comes between them). A background lane starts only on a node
  whose proseStatus is final and that holds what the lane reads: motifs need prose; dream and handoff need an
  established scene (prose or explicit facts) or a narrative line the model transcript carries; a purely internal
  step starts none. So none ever sees a pending node.
*)

CONSTANTS
  MaxRuns,
  MaxNodes,
  MaxAmend,
  CheckBeforeCommit,
  CommitEarly,
  CommitChecksStop,
  SweepOnRestart,
  RetryReusesPre,
  HaltKeepsStory,
  StopCarriesRunId,
  AmendBusy,
  RetryNeedsLeaf

Runs == 1..MaxRuns
Nodes == 1..MaxNodes
Kinds == {"none", "advance", "swipe", "reword", "retry"}
Pcs == {"idle", "pre", "diverted", "frozen", "narrating", "streaming", "post", "done", "rejected", "dead"}
LivePcs == {"pre", "diverted", "frozen", "narrating", "streaming", "post"}
Statuses == {"none", "pending", "generated", "omitted", "failed", "stopped"}
Settled == {"generated", "omitted", "failed", "stopped"}

VARIABLES
  up,          \* the process is running
  busy,        \* 0 or the run the story holds (story-turn.ts run)
  nextRun,     \* next run id
  nextNode,    \* next node id (Log.next)
  kind,        \* [Runs -> Kinds]
  pc,          \* [Runs -> Pcs]
  stopped,     \* [Runs -> BOOLEAN]: signal.stopped()
  stopKind,    \* [Runs -> {"none", "withdrawn", "halted"}]
  target,      \* [Runs -> 0..MaxNodes]: advance/swipe: the parent (0 = root); reword/retry: the node acted on
  rnode,       \* [Runs -> 0..MaxNodes]: the node the run writes, once committed
  rverdict,    \* [Runs -> 0..MaxRuns]: the pre the run narrates on
  rnarrate,    \* [Runs -> BOOLEAN]: the frozen plan's narrate
  rsnap,       \* [Runs -> 0..MaxAmend]: the node's amendments as the run last read them (a whole-node write puts them back)
  parent,      \* [Nodes -> 0..MaxNodes]
  status,      \* [Nodes -> Statuses]: proseStatus ("none": no such node)
  verdict,     \* [Nodes -> 0..MaxRuns]: the node's pre
  narrate,     \* [Nodes -> BOOLEAN]: the node's frozenPlan.narrate
  prose,       \* [Nodes -> BOOLEAN]: prose landed on the node
  amends,      \* [Nodes -> 0..MaxAmend]: amendments stored on the node
  creator,     \* ghost [Nodes -> 0..MaxRuns]: the run that committed the node
  rewordOf,    \* ghost [Nodes -> 0..MaxNodes]: the node a reword copied its pre from
  verdict0,    \* ghost [Nodes -> 0..MaxRuns]: the pre the node was committed with
  amendsMade,  \* ghost [Nodes -> 0..MaxAmend]: amendments ever accepted on the node
  revealed,    \* ghost: verdicts the player has seen (a committed node, or prose narrated on it)
  addressed,   \* ghost: run ids the player sent a stop to
  inflight,    \* stop messages on their way (sandbox control channel, HTTP), each naming a run id
  lostRevealed,\* ghost: a crash lost a verdict the player had seen
  filledUnderChildren \* ghost: a retry landed prose on a node that already had children

vars == <<up, busy, nextRun, nextNode, kind, pc, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap,
          parent, status, verdict, narrate, prose, amends,
          creator, rewordOf, verdict0, amendsMade, revealed, addressed, inflight, lostRevealed, filledUnderChildren>>

runVars == <<kind, pc, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
nodeVars == <<parent, status, verdict, narrate, prose, amends>>
ghostVars == <<creator, rewordOf, verdict0, amendsMade, revealed, addressed, inflight, lostRevealed, filledUnderChildren>>

Exists(n) == status[n] /= "none"
Children(n) == {m \in Nodes : Exists(m) /\ parent[m] = n}
Live(r) == pc[r] \in LivePcs
Release(r) == busy' = IF busy = r THEN 0 ELSE busy

Init ==
  /\ up = TRUE
  /\ busy = 0
  /\ nextRun = 1
  /\ nextNode = 1
  /\ kind = [r \in Runs |-> "none"]
  /\ pc = [r \in Runs |-> "idle"]
  /\ stopped = [r \in Runs |-> FALSE]
  /\ stopKind = [r \in Runs |-> "none"]
  /\ target = [r \in Runs |-> 0]
  /\ rnode = [r \in Runs |-> 0]
  /\ rverdict = [r \in Runs |-> 0]
  /\ rnarrate = [r \in Runs |-> FALSE]
  /\ rsnap = [r \in Runs |-> 0]
  /\ parent = [n \in Nodes |-> 0]
  /\ status = [n \in Nodes |-> "none"]
  /\ verdict = [n \in Nodes |-> 0]
  /\ narrate = [n \in Nodes |-> FALSE]
  /\ prose = [n \in Nodes |-> FALSE]
  /\ amends = [n \in Nodes |-> 0]
  /\ creator = [n \in Nodes |-> 0]
  /\ rewordOf = [n \in Nodes |-> 0]
  /\ verdict0 = [n \in Nodes |-> 0]
  /\ amendsMade = [n \in Nodes |-> 0]
  /\ revealed = {}
  /\ addressed = {}
  /\ inflight = {}
  /\ lostRevealed = FALSE
  /\ filledUnderChildren = FALSE

CanStart == up /\ busy = 0 /\ nextRun <= MaxRuns

\* story-turn.ts start(advance / swipe), narration.ts pend: card.logic.act runs on the parent's state; nothing is stored yet.
StartRolled(p, k) ==
  /\ CanStart
  /\ nextNode <= MaxNodes
  /\ LET r == nextRun IN
       /\ busy' = r
       /\ nextRun' = nextRun + 1
       /\ kind' = [kind EXCEPT ![r] = k]
       /\ pc' = [pc EXCEPT ![r] = "pre"]
       /\ target' = [target EXCEPT ![r] = p]
       /\ rverdict' = [rverdict EXCEPT ![r] = r]
  /\ UNCHANGED <<up, nextNode, stopped, stopKind, rnode, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

StartAdvance(p) ==
  /\ IF p = 0 THEN TRUE ELSE status[p] \in Settled
  /\ StartRolled(p, "advance")

\* session.ts swipe: a sibling from the parent, the whole action again: pre-logic rolls anew.
StartSwipe(n) ==
  /\ status[n] \in Settled
  /\ StartRolled(parent[n], "swipe")

\* session.ts reword: a sibling that keeps the original's pre (verdict, seed) and frozen plan, and narrates again.
StartReword(n) ==
  /\ CanStart
  /\ nextNode <= MaxNodes
  /\ status[n] \in Settled
  /\ narrate[n]
  /\ LET r == nextRun IN
       /\ busy' = r
       /\ nextRun' = nextRun + 1
       /\ kind' = [kind EXCEPT ![r] = "reword"]
       /\ pc' = [pc EXCEPT ![r] = "frozen"]
       /\ target' = [target EXCEPT ![r] = n]
       /\ rverdict' = [rverdict EXCEPT ![r] = verdict[n]]
       /\ rnarrate' = [rnarrate EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<up, nextNode, stopped, stopKind, rnode, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

(* narration.ts retry, runStage(node, "narrate"): in place on a failed node (or one stopped before any prose); the
   node is written pending again for the run, its pre and frozen plan as stored. *)
StartRetry(n) ==
  /\ CanStart
  /\ \/ status[n] = "failed"
     \/ status[n] = "stopped" /\ ~prose[n]
  /\ RetryNeedsLeaf => Children(n) = {}
  /\ LET r == nextRun
         v == IF RetryReusesPre THEN verdict[n] ELSE r
     IN
       /\ busy' = r
       /\ nextRun' = nextRun + 1
       /\ kind' = [kind EXCEPT ![r] = "retry"]
       /\ pc' = [pc EXCEPT ![r] = "frozen"]
       /\ target' = [target EXCEPT ![r] = n]
       /\ rnode' = [rnode EXCEPT ![r] = n]
       /\ rverdict' = [rverdict EXCEPT ![r] = v]
       /\ rnarrate' = [rnarrate EXCEPT ![r] = TRUE]
       /\ rsnap' = [rsnap EXCEPT ![r] = amends[n]]
       /\ status' = [status EXCEPT ![n] = "pending"]
       /\ verdict' = [verdict EXCEPT ![n] = v]
  /\ UNCHANGED <<up, nextNode, stopped, stopKind, parent, narrate, prose, amends>>
  /\ UNCHANGED ghostVars

\* narration.ts pend: pure (when) storybook diverts on preState + pre events pick the knots active this turn. Nothing stored.
Divert(r) ==
  /\ up
  /\ pc[r] = "pre"
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "diverted"]
  /\ UNCHANGED <<up, busy, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

(* plans.ts planOf: merge the active knots' pipeline policies under the player's clamp; a conflict refuses the action
   (Rejected); otherwise the plan freezes. *)
Freeze(r, conflict, nar) ==
  /\ up
  /\ pc[r] = "diverted"
  /\ ~stopped[r]
  /\ IF conflict
     THEN /\ pc' = [pc EXCEPT ![r] = "rejected"]
          /\ Release(r)
          /\ UNCHANGED <<rnarrate, status, narrate>>
     ELSE /\ pc' = [pc EXCEPT ![r] = "frozen"]
          /\ rnarrate' = [rnarrate EXCEPT ![r] = nar]
          /\ UNCHANGED busy
          /\ IF rnode[r] /= 0
             THEN /\ narrate' = [narrate EXCEPT ![rnode[r]] = nar]
                  /\ status' = [status EXCEPT ![rnode[r]] = IF nar THEN "pending" ELSE "omitted"]
             ELSE UNCHANGED <<status, narrate>>
  /\ UNCHANGED <<up, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rsnap>>
  /\ UNCHANGED <<parent, verdict, prose, amends>>
  /\ UNCHANGED ghostVars

\* The node's fields as a run creates it: pending (or omitted, or with its prose when it lands late).
NewNode(r, n, st, pr) ==
  /\ status' = [status EXCEPT ![n] = st]
  /\ parent' = [parent EXCEPT ![n] = IF kind[r] = "reword" THEN parent[target[r]] ELSE target[r]]
  /\ verdict' = [verdict EXCEPT ![n] = rverdict[r]]
  /\ narrate' = [narrate EXCEPT ![n] = IF pc[r] \in {"pre", "diverted"} THEN TRUE ELSE rnarrate[r]]
  /\ prose' = [prose EXCEPT ![n] = pr]
  /\ creator' = [creator EXCEPT ![n] = r]
  /\ rewordOf' = [rewordOf EXCEPT ![n] = IF kind[r] = "reword" THEN target[r] ELSE 0]
  /\ verdict0' = [verdict0 EXCEPT ![n] = rverdict[r]]
  /\ revealed' = revealed \cup {rverdict[r]}
  /\ nextNode' = nextNode + 1
  /\ rnode' = [rnode EXCEPT ![r] = n]

(* narration.ts pend: commit the pending node (pre, seed, frozenPlan) in one uninterruptible write, before any model
   call. Reached by a run's fiber even after a withdrawn stop freed the story, unless the commit checks the signal. *)
Commit(r) ==
  /\ up
  /\ CommitEarly
  /\ rnode[r] = 0
  /\ kind[r] \in {"advance", "swipe", "reword"}
  /\ nextNode <= MaxNodes
  /\ IF CheckBeforeCommit THEN pc[r] = "frozen" ELSE pc[r] \in {"pre", "diverted", "frozen"}
  /\ CommitChecksStop => ~stopped[r]
  /\ NewNode(r, nextNode, IF pc[r] = "frozen" /\ ~rnarrate[r] THEN "omitted" ELSE "pending", FALSE)
  /\ UNCHANGED <<up, busy, nextRun, kind, pc, stopped, stopKind, target, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED amends
  /\ UNCHANGED <<amendsMade, addressed, inflight, lostRevealed, filledUnderChildren>>

\* narration.ts fill: lookup (written onto the node as it settles), then the narrate request; the node stays pending.
StartNarrate(r) ==
  /\ up
  /\ pc[r] = "frozen"
  /\ rnarrate[r]
  /\ ~stopped[r]
  /\ CommitEarly => rnode[r] /= 0
  /\ pc' = [pc EXCEPT ![r] = "narrating"]
  /\ UNCHANGED <<up, busy, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

\* A plan with narrate off: no model call; the node is "omitted" (created here when it lands late).
Omit(r) ==
  /\ up
  /\ pc[r] = "frozen"
  /\ ~rnarrate[r]
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "post"]
  /\ IF CommitEarly
     THEN /\ rnode[r] /= 0
          /\ UNCHANGED <<nextNode, rnode, parent, status, verdict, narrate, prose,
                         creator, rewordOf, verdict0, revealed>>
     ELSE /\ rnode[r] = 0
          /\ nextNode <= MaxNodes
          /\ NewNode(r, nextNode, "omitted", FALSE)
  /\ UNCHANGED <<up, busy, nextRun, kind, stopped, stopKind, target, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED amends
  /\ UNCHANGED <<amendsMade, addressed, inflight, lostRevealed, filledUnderChildren>>

\* The first non-empty prose chunk streams (capabilities/narrate.ts): the player reads the verdict's consequences.
FirstProse(r) ==
  /\ up
  /\ pc[r] = "narrating"
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "streaming"]
  /\ revealed' = revealed \cup {rverdict[r]}
  /\ UNCHANGED <<up, busy, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED <<creator, rewordOf, verdict0, amendsMade, addressed, inflight, lostRevealed, filledUnderChildren>>

\* narration.ts fill, on its way out: narrate fails before any prose (a 503); the node is "failed" with its pre.
NarrateFail(r) ==
  /\ up
  /\ pc[r] = "narrating"
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ Release(r)
  /\ status' = IF rnode[r] /= 0 THEN [status EXCEPT ![rnode[r]] = "failed"] ELSE status
  /\ UNCHANGED <<up, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED <<parent, verdict, narrate, prose, amends>>
  /\ UNCHANGED ghostVars

(* narration.ts fill: the prose (whole, or cut by a halted stop) is written onto the node as the run built it, its
   amendments as the run read them; a stopped run ends here. *)
Land(r) ==
  /\ up
  /\ pc[r] = "streaming"
  /\ pc' = [pc EXCEPT ![r] = IF stopped[r] THEN "done" ELSE "post"]
  /\ IF stopped[r] THEN Release(r) ELSE UNCHANGED busy
  /\ LET st == IF stopped[r] THEN "stopped" ELSE "generated" IN
     IF rnode[r] /= 0
     THEN LET n == rnode[r] IN
          /\ status' = [status EXCEPT ![n] = st]
          /\ prose' = [prose EXCEPT ![n] = TRUE]
          /\ amends' = [amends EXCEPT ![n] = rsnap[r]]
          /\ filledUnderChildren' = (filledUnderChildren \/ (kind[r] = "retry" /\ Children(n) /= {}))
          /\ UNCHANGED <<nextNode, rnode, parent, verdict, narrate, creator, rewordOf, verdict0, revealed>>
     ELSE /\ nextNode <= MaxNodes
          /\ NewNode(r, nextNode, st, TRUE)
          /\ UNCHANGED <<amends, filledUnderChildren>>
  /\ UNCHANGED <<up, nextRun, kind, stopped, stopKind, target, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED <<amendsMade, addressed, inflight, lostRevealed>>

(* A halted stop before any prose (signal.onStop): the lookup or the narrate request is cut, and fill, on its way
   out, writes the pending node "stopped" with its pre (an omitted one stays omitted). *)
Halt(r) ==
  /\ up
  /\ pc[r] \in {"pre", "diverted", "frozen", "narrating"}
  /\ stopKind[r] = "halted"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ Release(r)
  /\ status' = IF rnode[r] /= 0 /\ status[rnode[r]] = "pending" THEN [status EXCEPT ![rnode[r]] = "stopped"] ELSE status
  /\ UNCHANGED <<up, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED <<parent, verdict, narrate, prose, amends>>
  /\ UNCHANGED ghostVars

\* run.ts after: polish, record, theaters (each patches the node in place); a stop cuts them. The run ends.
Post(r) ==
  /\ up
  /\ pc[r] = "post"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ Release(r)
  /\ UNCHANGED <<up, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

\* FiberHandle.clear(runHandle): the interrupt reaches a withdrawn run's fiber.
Interrupt(r) ==
  /\ stopKind[r] = "withdrawn"
  /\ Live(r)
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<up, busy, nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED ghostVars

\* The player presses Stop on run r as their screen shows it (possibly a run that has already ended).
StopSend(r) ==
  /\ up
  /\ r < nextRun
  /\ r \notin addressed
  /\ addressed' = addressed \cup {r}
  /\ inflight' = inflight \cup {r}
  /\ UNCHANGED <<up, busy, nextRun, nextNode>>
  /\ UNCHANGED runVars
  /\ UNCHANGED nodeVars
  /\ UNCHANGED <<creator, rewordOf, verdict0, amendsMade, revealed, lostRevealed, filledUnderChildren>>

(* story-turn.ts stop: reaches the story; with a runId it stops only that run. Halted once the run's node exists (the log's
   next id moved; a stage run on a node always); withdrawn (the story freed at once, the fiber interrupted later)
   before. A halted run holds the story until its fiber ends, and writes the node's status itself. *)
StopArrive(m) ==
  /\ up
  /\ m \in inflight
  /\ inflight' = inflight \ {m}
  /\ LET t == IF StopCarriesRunId THEN (IF busy = m THEN m ELSE 0) ELSE busy IN
     IF t = 0 \/ stopKind[t] /= "none"
     THEN UNCHANGED <<busy, stopped, stopKind, status>>
     ELSE IF rnode[t] /= 0 \/ pc[t] \in {"streaming", "post"}
     THEN /\ stopped' = [stopped EXCEPT ![t] = TRUE]
          /\ stopKind' = [stopKind EXCEPT ![t] = "halted"]
          /\ IF HaltKeepsStory
             THEN UNCHANGED <<busy, status>>
             ELSE /\ busy' = 0
                  /\ status' = IF rnode[t] /= 0 /\ status[rnode[t]] = "pending"
                               THEN [status EXCEPT ![rnode[t]] = "stopped"] ELSE status
     ELSE /\ stopped' = [stopped EXCEPT ![t] = TRUE]
          /\ stopKind' = [stopKind EXCEPT ![t] = "withdrawn"]
          /\ busy' = 0
          /\ UNCHANGED status
  /\ UNCHANGED <<up, nextRun, nextNode, kind, pc, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED <<parent, verdict, narrate, prose, amends>>
  /\ UNCHANGED <<creator, rewordOf, verdict0, amendsMade, revealed, addressed, lostRevealed, filledUnderChildren>>

\* session.ts amendAct / setField on a node (as an amendment), while a run may be in flight.
Amend(n) ==
  /\ up
  /\ Exists(n)
  /\ amends[n] < MaxAmend
  /\ AmendBusy => busy = 0
  /\ amends' = [amends EXCEPT ![n] = @ + 1]
  /\ amendsMade' = [amendsMade EXCEPT ![n] = @ + 1]
  /\ UNCHANGED <<up, busy, nextRun, nextNode>>
  /\ UNCHANGED runVars
  /\ UNCHANGED <<parent, status, verdict, narrate, prose>>
  /\ UNCHANGED <<creator, rewordOf, verdict0, revealed, addressed, inflight, lostRevealed, filledUnderChildren>>

\* The process dies anywhere: every run with it, every stop on its way; what was committed stays.
Crash ==
  /\ up
  /\ up' = FALSE
  /\ busy' = 0
  /\ pc' = [r \in Runs |-> IF Live(r) THEN "dead" ELSE pc[r]]
  /\ inflight' = {}
  /\ lostRevealed' = (lostRevealed \/ \E v \in revealed : ~\E n \in Nodes : Exists(n) /\ verdict[n] = v)
  /\ UNCHANGED <<nextRun, nextNode, kind, stopped, stopKind, target, rnode, rverdict, rnarrate, rsnap>>
  /\ UNCHANGED nodeVars
  /\ UNCHANGED <<creator, rewordOf, verdict0, amendsMade, revealed, addressed, filledUnderChildren>>

\* The process starts again; the story opens with every orphan pending node turned "failed" (story.ts, one write).
Restart ==
  /\ ~up
  /\ up' = TRUE
  /\ status' = [n \in Nodes |-> IF SweepOnRestart /\ status[n] = "pending" THEN "failed" ELSE status[n]]
  /\ UNCHANGED <<busy, nextRun, nextNode>>
  /\ UNCHANGED runVars
  /\ UNCHANGED <<parent, verdict, narrate, prose, amends>>
  /\ UNCHANGED ghostVars

Next ==
  \/ \E p \in 0..MaxNodes : StartAdvance(p)
  \/ \E n \in Nodes : StartSwipe(n) \/ StartReword(n) \/ StartRetry(n) \/ Amend(n)
  \/ \E r \in Runs :
       \/ Divert(r)
       \/ \E conflict, nar \in BOOLEAN : Freeze(r, conflict, nar)
       \/ Commit(r)
       \/ StartNarrate(r)
       \/ Omit(r)
       \/ FirstProse(r)
       \/ NarrateFail(r)
       \/ Land(r)
       \/ Halt(r)
       \/ Post(r)
       \/ Interrupt(r)
       \/ StopSend(r)
       \/ StopArrive(r)
  \/ Crash
  \/ Restart

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ up \in BOOLEAN
  /\ busy \in 0..MaxRuns
  /\ nextRun \in 1..(MaxRuns + 1)
  /\ nextNode \in 1..(MaxNodes + 1)
  /\ kind \in [Runs -> Kinds]
  /\ pc \in [Runs -> Pcs]
  /\ stopped \in [Runs -> BOOLEAN]
  /\ stopKind \in [Runs -> {"none", "withdrawn", "halted"}]
  /\ target \in [Runs -> 0..MaxNodes]
  /\ rnode \in [Runs -> 0..MaxNodes]
  /\ rverdict \in [Runs -> 0..MaxRuns]
  /\ rsnap \in [Runs -> 0..MaxAmend]
  /\ parent \in [Nodes -> 0..MaxNodes]
  /\ status \in [Nodes -> Statuses]
  /\ verdict \in [Nodes -> 0..MaxRuns]
  /\ amends \in [Nodes -> 0..MaxAmend]
  /\ revealed \subseteq 1..MaxRuns
  /\ addressed \subseteq Runs
  /\ inflight \subseteq addressed

\* A knot policy conflict refuses the action and leaves no node.
ConflictLeavesNoNode == \A r \in Runs : pc[r] = "rejected" => \A n \in Nodes : Exists(n) => creator[n] /= r

\* A withdrawn stop leaves no node.
WithdrawnLeavesNoNode == \A r \in Runs : stopKind[r] = "withdrawn" => \A n \in Nodes : Exists(n) => creator[n] /= r

\* A committed verdict is never rerolled in place (retry reuses it): only a swipe, a new node, rolls again.
VerdictNeverRerolled == \A n \in Nodes : Exists(n) => verdict[n] = verdict0[n]

\* A verdict the player has seen is on a node when the process dies.
RevealedVerdictKept == ~lostRevealed

\* A reword keeps the original's verdict.
RewordKeepsVerdict == \A n \in Nodes : Exists(n) /\ rewordOf[n] /= 0 => verdict[n] = verdict[rewordOf[n]]

\* While the process runs, a pending node belongs to the run that holds the story: none stays pending after restart.
NoOrphanPending ==
  up => \A n \in Nodes : status[n] = "pending" => \E r \in Runs : busy = r /\ rnode[r] = n /\ Live(r)

\* At most one live run writes a node.
OneWriter == \A n \in Nodes : Cardinality({r \in Runs : Live(r) /\ rnode[r] = n}) <= 1

\* A stop affects only the run it names: a late stop of an old run does nothing.
LateStopNoEffect == \A r \in Runs : stopped[r] => r \in addressed

\* No accepted act / setField is lost to a run's write.
NoAmendLost == \A n \in Nodes : amends[n] = amendsMade[n]

\* A retry never writes prose into a node its children were already narrated after.
NoProseUnderChildren == ~filledUnderChildren

\* The run that holds the story can always take its next step: no stop, crash or plan leaves the story busy for good.
RunStep(r) ==
  \/ Divert(r)
  \/ \E conflict, nar \in BOOLEAN : Freeze(r, conflict, nar)
  \/ Commit(r)
  \/ StartNarrate(r)
  \/ Omit(r)
  \/ FirstProse(r)
  \/ NarrateFail(r)
  \/ Land(r)
  \/ Halt(r)
  \/ Post(r)
  \/ Interrupt(r)
NoStuckRun == busy /= 0 => ENABLED RunStep(busy)

====
