---- MODULE TurnLifecycle ----
EXTENDS Naturals

(*
  Model-checks turn request sequencing, stop (withdrawn vs halted), prose
  streaming queue lag, passage child landing vs skipStage("passage"),
  unheard failure delivery on subscriber disconnect + attach, re-entering
  start() after withdrawn while the old fiber is still winding down, and the
  run's id: a stop or skip naming a run, delivered however late (after that run
  ended, while the next runs), reaches that run or nothing.

  Run:
    everystate -workers auto packages/server/spec/TurnLifecycle.tla
    everystate -workers auto -config packages/server/spec/TurnLifecycleBroken.cfg packages/server/spec/TurnLifecycle.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/server/src/turn.ts                     : start, stop, skip, track, catchCause, attach, end
  - packages/runtime/src/pipeline/signal.ts         : makeSignal (stopped, markProse, hasProse, onSkip)
  - packages/runtime/src/pipeline/stages/narration.ts : narrate (markProse), land (uninterruptible atomic commit)
  - packages/runtime/src/pipeline/run.ts            : passage (skippable + landed check -> after)

  Bounds:
  - MaxRuns = 2 (sufficient for withdrawn -> re-entrant start interference and all single-run races).
  - FixedGuards = TRUE models the hardened code; FALSE disables the four lifecycle guards and lets a late stop or skip
    land on whatever runs when it arrives (no run id).
  - One stop and one skip naming each run, sent while it runs (a client learns the id only then), delivered any time.
  - Leaves out background prepareMotifs / pendingDream scheduling and multi-subscriber fan-out.
*)

CONSTANTS
  MaxRuns,
  FixedGuards

Runs == 1..MaxRuns

VARIABLES
  runId,             \* 0 (idle) or active run id in 1..MaxRuns (turn.ts:run)
  nextRun,           \* next run id to allocate (1..MaxRuns+1)
  pc,                \* [Runs -> {"idle","lookup","prose_emitted","prose_tracked","landed","passage_landed","done","failed"}]
  stopped,           \* [Runs -> BOOLEAN] (signal.stopped())
  stopKind,          \* [Runs -> {"none","withdrawn","halted"}]
  hasProse,          \* [Runs -> BOOLEAN] (signal.hasProse())
  halts,             \* [Runs -> BOOLEAN] (r.halts, set asynchronously by track())
  nodeLanded,        \* [Runs -> BOOLEAN] (main node committed to Log)
  passageChild,      \* [Runs -> {"none","unsettled","settled"}]
  passageSkipped,    \* [Runs -> BOOLEAN] (skipStage("passage") sent)
  subState,          \* [Runs -> {"open","closing","none"}]
  errDelivered,      \* [Runs -> BOOLEAN] (live subscriber received error)
  failedStored,      \* 0 or run id stored in turn.ts:failed
  errHeardByAttach,  \* [Runs -> BOOLEAN] (attach() consumed failedStored)
  stopSent,          \* [Runs -> BOOLEAN] a stop naming the run is on its way (POST /stop?runId)
  stopAsked,         \* [Runs -> BOOLEAN] some stop named the run (history)
  skipSent,          \* [Runs -> BOOLEAN] a skip naming the run is on its way (skipStage with runId)
  skipAsked          \* [Runs -> BOOLEAN] some skip named the run (history)

coreVars == <<
  runId, nextRun, pc, stopped, stopKind, hasProse, halts,
  nodeLanded, passageChild, passageSkipped, subState,
  errDelivered, failedStored, errHeardByAttach
>>
msgVars == <<stopSent, stopAsked, skipSent, skipAsked>>
vars == <<coreVars, msgVars>>

Init ==
  /\ runId = 0
  /\ nextRun = 1
  /\ pc = [r \in Runs |-> "idle"]
  /\ stopped = [r \in Runs |-> FALSE]
  /\ stopKind = [r \in Runs |-> "none"]
  /\ hasProse = [r \in Runs |-> FALSE]
  /\ halts = [r \in Runs |-> FALSE]
  /\ nodeLanded = [r \in Runs |-> FALSE]
  /\ passageChild = [r \in Runs |-> "none"]
  /\ passageSkipped = [r \in Runs |-> FALSE]
  /\ subState = [r \in Runs |-> "none"]
  /\ errDelivered = [r \in Runs |-> FALSE]
  /\ failedStored = 0
  /\ errHeardByAttach = [r \in Runs |-> FALSE]
  /\ stopSent = [r \in Runs |-> FALSE]
  /\ stopAsked = [r \in Runs |-> FALSE]
  /\ skipSent = [r \in Runs |-> FALSE]
  /\ skipAsked = [r \in Runs |-> FALSE]

\* turn.ts:start — starts a new run when idle; clears any prior unheard failure.
Start(r) ==
  /\ runId = 0
  /\ r = nextRun
  /\ r <= MaxRuns
  /\ runId' = r
  /\ nextRun' = nextRun + 1
  /\ pc' = [pc EXCEPT ![r] = "lookup"]
  /\ subState' = [subState EXCEPT ![r] = "open"]
  /\ failedStored' = 0
  /\ UNCHANGED <<stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, errDelivered, errHeardByAttach>>

\* narration.ts:270-275 — first non-empty prose chunk emitted into emitting()'s queue (ahead of track()).
EmitProse(r) ==
  /\ pc[r] = "lookup"
  /\ ~stopped[r]
  /\ pc' = [pc EXCEPT ![r] = "prose_emitted"]
  /\ hasProse' = [hasProse EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, halts, nodeLanded, passageChild, passageSkipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* turn.ts:track — asynchronously drains emitting()'s queue and sets r.halts = TRUE.
TrackProse(r) ==
  /\ pc[r] = "prose_emitted"
  /\ pc' = [pc EXCEPT ![r] = "prose_tracked"]
  /\ halts' = [halts EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, hasProse, nodeLanded, passageChild, passageSkipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* turn.ts:stop — decides "halted" vs "withdrawn".
Stop(r) ==
  /\ runId = r
  /\ stopKind[r] = "none"
  /\ LET shouldHalt == halts[r] \/ nodeLanded[r] \/ (FixedGuards /\ hasProse[r])
     IN IF shouldHalt
        THEN /\ stopKind' = [stopKind EXCEPT ![r] = "halted"]
             /\ stopped' = [stopped EXCEPT ![r] = TRUE]
             /\ UNCHANGED <<runId, nextRun, pc, hasProse, halts, nodeLanded, passageChild, passageSkipped, subState, errDelivered, failedStored, errHeardByAttach>>
        ELSE /\ stopKind' = [stopKind EXCEPT ![r] = "withdrawn"]
             /\ stopped' = [stopped EXCEPT ![r] = IF FixedGuards THEN TRUE ELSE stopped[r]]
             /\ runId' = 0
             /\ subState' = [subState EXCEPT ![r] = "none"]
             /\ UNCHANGED <<nextRun, pc, hasProse, halts, nodeLanded, passageChild, passageSkipped, errDelivered, failedStored, errHeardByAttach>>

\* FiberHandle.clear(runHandle) — asynchronous interruption reaches a withdrawn fiber.
InterruptWithdrawn(r) ==
  /\ stopKind[r] = "withdrawn"
  /\ pc[r] \in {"lookup", "prose_emitted", "prose_tracked"}
  /\ pc' = [pc EXCEPT ![r] = "done"]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* narration.ts:land (normal turn) — commits main node.
\* From "lookup", only possible if signal.stopped() is FALSE (pre-fix withdrawn leaves stopped[r] = FALSE!).
\* From prose states, halted narration still lands partial prose as a `stopped` node and finishes.
LandNode(r) ==
  /\ \/ (pc[r] = "lookup" /\ ~stopped[r])
     \/ pc[r] \in {"prose_emitted", "prose_tracked"}
  /\ nodeLanded' = [nodeLanded EXCEPT ![r] = TRUE]
  /\ halts' = [halts EXCEPT ![r] = TRUE]
  /\ IF stopped[r]
     THEN /\ pc' = [pc EXCEPT ![r] = "done"]
          /\ runId' = IF runId = r THEN 0 ELSE runId
          /\ subState' = [subState EXCEPT ![r] = IF runId = r THEN "none" ELSE subState[r]]
     ELSE /\ pc' = [pc EXCEPT ![r] = "landed"]
          /\ UNCHANGED <<runId, subState>>
  /\ UNCHANGED <<nextRun, stopped, stopKind, hasProse, passageChild, passageSkipped, errDelivered, failedStored, errHeardByAttach>>

\* narration.ts:land (passage child) — atomically commits parent passage:committed + passage child node,
\* then yields on emit() before skippable() returns.
LandPassageChild(r) ==
  /\ pc[r] = "landed"
  /\ ~stopped[r]
  /\ ~passageSkipped[r]
  /\ pc' = [pc EXCEPT ![r] = "passage_landed"]
  /\ passageChild' = [passageChild EXCEPT ![r] = "unsettled"]
  /\ UNCHANGED <<runId, nextRun, stopped, stopKind, hasProse, halts, nodeLanded, passageSkipped, subState, errDelivered, failedStored, errHeardByAttach>>

\* turn.ts:skip -> signal.send({ kind: "skip", stage: "passage" })
SkipPassage(r) ==
  /\ runId = r
  /\ pc[r] \in {"landed", "passage_landed"}
  /\ ~stopped[r]
  /\ ~passageSkipped[r]
  /\ passageSkipped' = [passageSkipped EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, subState, errDelivered, failedStored, errHeardByAttach>>

\* run.ts:159-175 — passage completes (either no child landed, or child landed and after() runs).
FinishPassage(r) ==
  \/ /\ pc[r] = "landed"
     /\ pc' = [pc EXCEPT ![r] = "done"]
     /\ runId' = IF runId = r THEN 0 ELSE runId
     /\ subState' = [subState EXCEPT ![r] = IF runId = r THEN "none" ELSE subState[r]]
     /\ UNCHANGED <<nextRun, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, errDelivered, failedStored, errHeardByAttach>>
  \/ /\ pc[r] = "passage_landed"
     /\ pc' = [pc EXCEPT ![r] = "done"]
     /\ passageChild' = [passageChild EXCEPT ![r] =
          IF FixedGuards \/ ~passageSkipped[r] \/ stopped[r]
          THEN (IF stopped[r] THEN passageChild[r] ELSE "settled")
          ELSE "unsettled"]
     /\ runId' = IF runId = r THEN 0 ELSE runId
     /\ subState' = [subState EXCEPT ![r] = IF runId = r THEN "none" ELSE subState[r]]
     /\ UNCHANGED <<nextRun, stopped, stopKind, hasProse, halts, nodeLanded, passageSkipped, errDelivered, failedStored, errHeardByAttach>>

\* Subscriber disconnects: queue shuts down before Stream.ensuring deletes it from r.subs.
SubClosing(r) ==
  /\ runId = r
  /\ subState[r] = "open"
  /\ subState' = [subState EXCEPT ![r] = "closing"]
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, errDelivered, failedStored, errHeardByAttach>>

\* Stream.ensuring removes the disconnected queue from r.subs.
SubRemoved(r) ==
  /\ subState[r] = "closing"
  /\ subState' = [subState EXCEPT ![r] = "none"]
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, errDelivered, failedStored, errHeardByAttach>>

\* turn.ts:catchCause — run fails with non-interrupt error.
Fail(r) ==
  /\ runId = r
  /\ pc[r] \in {"lookup", "prose_emitted", "prose_tracked", "landed"}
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
  /\ UNCHANGED <<nextRun, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, errHeardByAttach>>

\* turn.ts:attach — late subscriber reads unheard failure when idle.
Attach ==
  /\ runId = 0
  /\ failedStored /= 0
  /\ errHeardByAttach' = [errHeardByAttach EXCEPT ![failedStored] = TRUE]
  /\ failedStored' = 0
  /\ UNCHANGED <<runId, nextRun, pc, stopped, stopKind, hasProse, halts, nodeLanded, passageChild, passageSkipped, subState, errDelivered>>

\* The run a message naming m reaches: m itself (turn.ts compares the id), or, without ids, whatever runs on arrival.
Target(m) == IF FixedGuards THEN m ELSE runId

\* A client learns a run's id only while it runs (its first event, an attach) and sends a stop naming it.
AskStop(r) ==
  /\ runId = r
  /\ ~stopAsked[r]
  /\ stopSent' = [stopSent EXCEPT ![r] = TRUE]
  /\ stopAsked' = [stopAsked EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<coreVars, skipSent, skipAsked>>

\* turn.ts:stop(runId) — arrives any time; the run it names, if still in flight, decides; anything else: nothing.
DeliverStop(m) ==
  /\ stopSent[m]
  /\ stopSent' = [stopSent EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<stopAsked, skipSent, skipAsked>>
  /\ LET t == Target(m) IN
       IF t # 0 /\ runId = t /\ stopKind[t] = "none" THEN Stop(t) ELSE UNCHANGED coreVars

\* turn.ts:stop() unnamed — a person's stop of whatever runs now, at once.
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

\* turn.ts:start(skipStage with runId) — the run it names takes it if its passage can still be skipped; else nothing.
DeliverSkip(m) ==
  /\ skipSent[m]
  /\ skipSent' = [skipSent EXCEPT ![m] = FALSE]
  /\ UNCHANGED <<stopSent, stopAsked, skipAsked>>
  /\ LET t == Target(m) IN
       IF t # 0 /\ runId = t /\ pc[t] \in {"landed", "passage_landed"} /\ ~stopped[t] /\ ~passageSkipped[t]
       THEN SkipPassage(t)
       ELSE UNCHANGED coreVars

Next ==
  \/ \E r \in Runs :
       \/ /\ \/ Start(r)
             \/ EmitProse(r)
             \/ TrackProse(r)
             \/ InterruptWithdrawn(r)
             \/ LandNode(r)
             \/ LandPassageChild(r)
             \/ FinishPassage(r)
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
       /\ pc[r] \in {"idle", "lookup", "prose_emitted", "prose_tracked", "landed", "passage_landed", "done", "failed"}
       /\ stopped[r] \in BOOLEAN
       /\ stopKind[r] \in {"none", "withdrawn", "halted"}
       /\ hasProse[r] \in BOOLEAN
       /\ halts[r] \in BOOLEAN
       /\ nodeLanded[r] \in BOOLEAN
       /\ passageChild[r] \in {"none", "unsettled", "settled"}
       /\ passageSkipped[r] \in BOOLEAN
       /\ subState[r] \in {"open", "closing", "none"}
       /\ errDelivered[r] \in BOOLEAN
       /\ errHeardByAttach[r] \in BOOLEAN
  /\ failedStored \in 0..MaxRuns
  /\ \A r \in Runs : {stopSent[r], stopAsked[r], skipSent[r], skipAsked[r]} \subseteq BOOLEAN

WithdrawnLeavesNoNode ==
  \A r \in Runs : stopKind[r] = "withdrawn" => ~nodeLanded[r]

NoProseLostOnStop ==
  \A r \in Runs : hasProse[r] => stopKind[r] /= "withdrawn"

NoCrossRunInterference ==
  \A r \in Runs :
    (stopKind[r] = "withdrawn" /\ runId /= 0 /\ runId /= r) => (~nodeLanded[r] /\ stopped[r])

PassageChildSettled ==
  \A r \in Runs : (pc[r] = "done" /\ ~stopped[r]) => passageChild[r] /= "unsettled"

\* A stop or a skip reaches only a run something named: a late one never lands on the run after it.
StopReachesOnlyItsRun ==
  \A r \in Runs : stopKind[r] # "none" => stopAsked[r]

SkipReachesOnlyItsRun ==
  \A r \in Runs : passageSkipped[r] => skipAsked[r]

UnheardFailureDelivered ==
  \A r \in Runs :
    (pc[r] = "failed" /\ ~errDelivered[r] /\ ~errHeardByAttach[r] /\ nextRun = r + 1) =>
      failedStored = r

====
