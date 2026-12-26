---- MODULE TurnLifecycle ----
EXTENDS Naturals

(*
  Model-checks the run's wire on one story: the stop (withdrawn before the run's node is written, halted after it),
  a withdrawn run's fiber still winding down while the next run starts, the failure a disconnected subscriber never
  heard (kept for the next attach), and the run's id: a stop or a skip naming a run, delivered however late (after
  that run ended, while the next runs), reaches that run or nothing. What the run writes on its node, the restart
  sweep, retries and amendments are PendingTurn.tla's.

  Run:
    timeout 60 everystate -workers 2 packages/server/spec/TurnLifecycle.tla
    timeout 60 everystate -workers 2 -config packages/server/spec/TurnLifecycleBroken.cfg packages/server/spec/TurnLifecycle.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/run-gate.ts                   : begin, stop/halt (the adapter's `written`: halted), named
                                                         (RunOver), onExit (the fault kept when no subscriber heard
                                                         it), attach, end
  - packages/runtime/src/story-turn.ts                 : the RP adapter: `written` (the log's next id moved), start's
                                                         skip (a cut at the stage's address)
  - packages/runtime/src/run-signal.ts                 : makeRunSignal (stopped, listen); pipeline/signal.ts turnSignal
  - packages/runtime/src/pipeline/stages/narration.ts  : pend (the node's write reads signal.stopped() in the same step)

  Bounds:
  - MaxRuns = 2 (enough for a withdrawn run's fiber against the next run, and every single-run race).
  - FixedGuards = TRUE models the code; FALSE lets a withdrawn run's write go on unstopped, drops a failure whose
    subscriber was closing, and lets a late stop or skip land on whatever runs when it arrives (no run id).
  - One stop and one skip naming each run, sent while it runs (a client learns the id only then), delivered any time.
  - Leaves out background passes (BackgroundCommit.tla) and the fan-out to several subscribers.
*)

CONSTANTS
  MaxRuns,
  FixedGuards

Runs == 1..MaxRuns

VARIABLES
  runId,             \* 0 (idle) or the run in flight (run-gate.ts run)
  nextRun,           \* next run id to allocate (1..MaxRuns+1)
  pc,                \* [Runs -> {"idle","open","written","done","failed"}]: "open" before its node is written
  stopped,           \* [Runs -> BOOLEAN] (signal.stopped())
  stopKind,          \* [Runs -> {"none","withdrawn","halted"}]
  skipped,           \* [Runs -> BOOLEAN] a stage of the run was skipped through its signal
  subState,          \* [Runs -> {"open","closing","none"}]: the starter's subscriber
  errDelivered,      \* [Runs -> BOOLEAN] (a live subscriber received the error)
  failedStored,      \* 0 or run id stored in run-gate.ts failed
  errHeardByAttach,  \* [Runs -> BOOLEAN] (attach() consumed failedStored)
  stopSent,          \* [Runs -> BOOLEAN] a stop naming the run is on its way (POST /stop?runId, the control channel)
  stopAsked,         \* [Runs -> BOOLEAN] some stop named the run (history)
  skipSent,          \* [Runs -> BOOLEAN] a skip naming the run is on its way (skipStage with runId)
  skipAsked          \* [Runs -> BOOLEAN] some skip named the run (history)

coreVars == <<runId, nextRun, pc, stopped, stopKind, skipped, subState, errDelivered, failedStored, errHeardByAttach>>
msgVars == <<stopSent, stopAsked, skipSent, skipAsked>>
vars == <<coreVars, msgVars>>

Init ==
  /\ runId = 0
  /\ nextRun = 1
  /\ pc = [r \in Runs |-> "idle"]
  /\ stopped = [r \in Runs |-> FALSE]
  /\ stopKind = [r \in Runs |-> "none"]
  /\ skipped = [r \in Runs |-> FALSE]
  /\ subState = [r \in Runs |-> "none"]
  /\ errDelivered = [r \in Runs |-> FALSE]
  /\ failedStored = 0
  /\ errHeardByAttach = [r \in Runs |-> FALSE]
  /\ stopSent = [r \in Runs |-> FALSE]
  /\ stopAsked = [r \in Runs |-> FALSE]
  /\ skipSent = [r \in Runs |-> FALSE]
  /\ skipAsked = [r \in Runs |-> FALSE]

\* run-gate.ts begin: a new run when idle; any unheard failure before it is cleared.
Start(r) ==
  /\ runId = 0
  /\ r = nextRun
  /\ r <= MaxRuns
  /\ runId' = r
  /\ nextRun' = nextRun + 1
  /\ pc' = [pc EXCEPT ![r] = "open"]
  /\ subState' = [subState EXCEPT ![r] = "open"]
  /\ failedStored' = 0
  /\ UNCHANGED <<stopped, stopKind, skipped, errDelivered, errHeardByAttach>>

\* narration.ts pend: the run's node is written, pending, before any model call; the write reads the Stop in the same
\* step, so a run stopped before it writes nothing. The run's fiber may reach it after a withdrawn stop freed the story.
Write(r) ==
  /\ pc[r] = "open"
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "written"]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, skipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* run-gate.ts stop: halted once the log's next id moved (story-turn.ts `written`: the run's node is written; the run holds the story until its
\* fiber ends and writes the node's status itself); withdrawn before (the story free at once, the fiber interrupted).
Stop(r) ==
  /\ runId = r
  /\ stopKind[r] = "none"
  /\ IF pc[r] = "written"
     THEN /\ stopKind' = [stopKind EXCEPT ![r] = "halted"]
          /\ stopped' = [stopped EXCEPT ![r] = TRUE]
          /\ UNCHANGED <<runId, nextRun, pc, skipped, subState, errDelivered, failedStored, errHeardByAttach>>
     ELSE /\ stopKind' = [stopKind EXCEPT ![r] = "withdrawn"]
          /\ stopped' = [stopped EXCEPT ![r] = IF FixedGuards THEN TRUE ELSE stopped[r]]
          /\ runId' = 0
          /\ subState' = [subState EXCEPT ![r] = "none"]
          /\ UNCHANGED <<nextRun, pc, skipped, errDelivered, failedStored, errHeardByAttach>>

\* FiberHandle.clear(handle): the interrupt reaches a withdrawn run's fiber, some time later.
InterruptWithdrawn(r) ==
  /\ stopKind[r] = "withdrawn"
  /\ pc[r] = "open"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, skipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* run-gate.ts end: the run's fiber ends (its node's status written, a halted run's too); the story is free.
End(r) ==
  /\ pc[r] = "written"
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ runId' = IF runId = r THEN 0 ELSE runId
  /\ subState' = [subState EXCEPT ![r] = IF runId = r THEN "none" ELSE subState[r]]
  /\ UNCHANGED <<nextRun, stopped, stopKind, skipped, errDelivered, failedStored, errHeardByAttach>>

\* A subscriber disconnects: its queue shuts down before Stream.ensuring deletes it from r.subs.
SubClosing(r) ==
  /\ runId = r
  /\ subState[r] = "open"
  /\ subState' = [subState EXCEPT ![r] = "closing"]
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, skipped, errDelivered, failedStored, errHeardByAttach>>

SubRemoved(r) ==
  /\ subState[r] = "closing"
  /\ subState' = [subState EXCEPT ![r] = "none"]
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, skipped, errDelivered, failedStored, errHeardByAttach>>

\* run-gate.ts onExit: the run fails (before its node, or after: a narration that failed leaves the node failed).
Fail(r) ==
  /\ runId = r
  /\ pc[r] \in {"open", "written"}
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "failed"]
  /\ runId' = 0
  /\ subState' = [subState EXCEPT ![r] = "none"]
  /\ IF subState[r] = "open"
     THEN /\ errDelivered' = [errDelivered EXCEPT ![r] = TRUE]
          /\ UNCHANGED failedStored
     ELSE IF subState[r] = "closing"
     THEN /\ UNCHANGED errDelivered
          /\ failedStored' = IF FixedGuards THEN r ELSE failedStored
     ELSE /\ UNCHANGED errDelivered
          /\ failedStored' = r
  /\ UNCHANGED <<nextRun, stopped, stopKind, skipped, errHeardByAttach>>

\* run-gate.ts attach: a late subscriber reads the unheard failure when idle.
Attach ==
  /\ runId = 0
  /\ failedStored /= 0
  /\ errHeardByAttach' = [errHeardByAttach EXCEPT ![failedStored] = TRUE]
  /\ failedStored' = 0
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, skipped, subState, errDelivered>>

\* The run a message naming m reaches: m itself (run-gate.ts compares the id), or, without ids, whatever runs on arrival.
Target(m) == IF FixedGuards THEN m ELSE runId

\* A client learns a run's id only while it runs (its first event, an attach) and sends a stop naming it.
AskStop(r) ==
  /\ runId = r
  /\ ~stopAsked[r]
  /\ stopSent' = [stopSent EXCEPT ![r] = TRUE]
  /\ stopAsked' = [stopAsked EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<coreVars, skipSent, skipAsked>>

\* run-gate.ts stop(runId): arrives any time; the run it names, if still in flight, decides; anything else: nothing.
DeliverStop(m) ==
  /\ stopSent[m]
  /\ stopSent' = [stopSent EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<stopAsked, skipSent, skipAsked>>
  /\ LET t == Target(m) IN
       IF t # 0 /\ runId = t /\ stopKind[t] = "none" THEN Stop(t) ELSE UNCHANGED coreVars

\* run-gate.ts stop() unnamed: a person's stop of whatever runs now, at once (the CLI's /stop with no run).
StopNow ==
  /\ runId # 0
  /\ stopKind[runId] = "none"
  /\ Stop(runId)
  /\ stopAsked' = [stopAsked EXCEPT ![runId] = TRUE]
  /\ UNCHANGED <<stopSent, skipSent, skipAsked>>

AskSkip(r) ==
  /\ runId = r
  /\ ~skipAsked[r]
  /\ skipSent' = [skipSent EXCEPT ![r] = TRUE]
  /\ skipAsked' = [skipAsked EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<coreVars, stopSent, stopAsked>>

\* story-turn.ts start(skipStage with runId), run-gate.ts send: the run it names takes it on its node while a stage there listens; else nothing.
DeliverSkip(m) ==
  /\ skipSent[m]
  /\ skipSent' = [skipSent EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<stopSent, stopAsked, skipAsked>>
  /\ LET t == Target(m) IN
       IF t # 0 /\ runId = t /\ pc[t] = "written" /\ ~stopped[t] /\ ~skipped[t]
       THEN /\ skipped' = [skipped EXCEPT ![t] = TRUE]
            /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, subState, errDelivered, failedStored, errHeardByAttach>>
       ELSE UNCHANGED coreVars

Next ==
  \/ \E r \in Runs :
       \/ /\ \/ Start(r)
             \/ Write(r)
             \/ InterruptWithdrawn(r)
             \/ End(r)
             \/ SubClosing(r)
             \/ SubRemoved(r)
             \/ Fail(r)
          /\ UNCHANGED msgVars
       \/ AskStop(r)
       \/ DeliverStop(r)
       \/ AskSkip(r)
       \/ DeliverSkip(r)
  \/ StopNow
  \/ Attach /\ UNCHANGED msgVars

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ runId \in 0..MaxRuns
  /\ nextRun \in 1..(MaxRuns + 1)
  /\ \A r \in Runs :
       /\ pc[r] \in {"idle", "open", "written", "done", "failed"}
       /\ stopped[r] \in BOOLEAN
       /\ stopKind[r] \in {"none", "withdrawn", "halted"}
       /\ skipped[r] \in BOOLEAN
       /\ subState[r] \in {"open", "closing", "none"}
       /\ errDelivered[r] \in BOOLEAN
       /\ errHeardByAttach[r] \in BOOLEAN
  /\ failedStored \in 0..MaxRuns
  /\ \A r \in Runs : {stopSent[r], stopAsked[r], skipSent[r], skipAsked[r]} \subseteq BOOLEAN

\* A withdrawn run never writes its node, though its fiber outlives the stop and the next run has started.
WithdrawnLeavesNoNode == \A r \in Runs : stopKind[r] = "withdrawn" => pc[r] /= "written"

\* A stop or a skip reaches only a run something named: a late one never lands on the run after it.
StopReachesOnlyItsRun == \A r \in Runs : stopKind[r] # "none" => stopAsked[r]

SkipReachesOnlyItsRun == \A r \in Runs : skipped[r] => skipAsked[r]

\* A failure no subscriber heard is kept for the next attach.
UnheardFailureDelivered ==
  \A r \in Runs :
    (pc[r] = "failed" /\ ~errDelivered[r] /\ ~errHeardByAttach[r] /\ nextRun = r + 1) =>
      failedStored = r

====
