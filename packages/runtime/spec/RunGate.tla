---- MODULE RunGate ----
EXTENDS Naturals, FiniteSets

(*
  Model-checks the run gate (#352, run-gate.ts) where TurnLifecycle.tla (packages/server/spec) leaves off: the run's
  events reaching the gate a step after the write they report, subscribers that come and go, and questions a run puts to
  whoever answers. The run's lifecycle itself (a withdrawn run's fiber against the next run, a stop or a cut named by a
  run id, a failure nobody heard) is TurnLifecycle.tla's. Two promises:
  - a withdrawn run left nothing written: the stop decides from the store, read in the stop's own step, never from the
    events, which reach the gate's snapshot a step after the write that they report;
  - no question waits with nobody to answer it: it is open only on the run in flight, unstopped, while one who answers
    is subscribed to it; a stop, the run's end and the last answerer leaving answer it none (fail closed).

  Run:
    timeout 90 everystate -workers 2 packages/runtime/spec/RunGate.tla
    timeout 90 everystate -workers 2 -config packages/runtime/spec/RunGateBroken.cfg packages/runtime/spec/RunGate.tla
    # or: vp run verify:spec

  Code mapping (run-gate.ts unless named):
  - begin                          -> Begin
  - the adapter's run writing its store (RP: the session writes the node pending, reading the Stop in the same step)
                                   -> Write; the write's event folded by `reduce` -> Report
  - run-signal.ts ask, gate `ask`  -> Ask (none at once with no answerer); gate `answer` -> Answer
  - subscribe (begin's starter, attach, follow) -> Subscribe; a subscriber's stream ending (`leave`) -> Leave
  - stop / `halt` (the `written` probe)  -> Stop; abort / close -> Abort
  - the run's fiber exit (`onExit`: done, halted or failed) -> Finish

  Constants (TRUE is the design rule; the Broken cfg turns both off and is caught at NoQuestionUnheard; StoreAtStop
  off alone is caught at WithdrawnWroteNothing: a stop between Write and Report withdraws a run that wrote):
  - StoreAtStop : a stop reads the store (FALSE: the snapshot, what the events reported so far)
  - CloseUnheard : a stop or the last answerer leaving answers the open question none (FALSE: it waits on)

  Bounds: MaxRuns = 2, Subs = {s1, s2} (one who answers and one who reads, or two who answer and the last to leave).
*)

CONSTANTS MaxRuns, Subs, StoreAtStop, CloseUnheard

VARIABLES
  runs,      \* runs begun; run ids are 1..runs
  cur,       \* the run in flight, 0 when none
  wrote,     \* the run's write is in the store
  reported,  \* the write's event reached the gate's snapshot
  stopped,   \* the run's signal is stopped
  withdrawn, \* a stop withdrew the run
  asking,    \* the run waits on an open question
  sub,       \* the run whose stream each subscriber reads, 0 when none
  answers    \* the subscriber answers questions

vars == <<runs, cur, wrote, reported, stopped, withdrawn, asking, sub, answers>>
Runs == 1..MaxRuns

Init ==
  /\ runs = 0
  /\ cur = 0
  /\ wrote = [r \in Runs |-> FALSE]
  /\ reported = [r \in Runs |-> FALSE]
  /\ stopped = [r \in Runs |-> FALSE]
  /\ withdrawn = [r \in Runs |-> FALSE]
  /\ asking = [r \in Runs |-> FALSE]
  /\ sub = [s \in Subs |-> 0]
  /\ answers = [s \in Subs |-> FALSE]

Answerer(r, subs) == \E s \in Subs : subs[s] = r /\ answers[s]
\* The run over: no longer the conversation's, its question answered none, its subscribers' streams ended.
Over(r) ==
  /\ cur' = 0
  /\ asking' = [asking EXCEPT ![r] = FALSE]
  /\ sub' = [s \in Subs |-> IF sub[s] = r THEN 0 ELSE sub[s]]

Begin ==
  /\ cur = 0
  /\ runs < MaxRuns
  /\ runs' = runs + 1
  /\ cur' = runs + 1
  /\ UNCHANGED <<wrote, reported, stopped, withdrawn, asking, sub, answers>>

Write(r) ==
  /\ cur = r /\ ~wrote[r] /\ ~stopped[r]
  /\ wrote' = [wrote EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<runs, cur, reported, stopped, withdrawn, asking, sub, answers>>

Report(r) ==
  /\ cur = r /\ wrote[r] /\ ~reported[r]
  /\ reported' = [reported EXCEPT ![r] = TRUE]
  /\ UNCHANGED <<runs, cur, wrote, stopped, withdrawn, asking, sub, answers>>

\* Asked with nobody who answers, or once stopped: none at once, nothing opens.
Ask(r) ==
  /\ cur = r /\ wrote[r] /\ ~asking[r] /\ ~stopped[r]
  /\ asking' = [asking EXCEPT ![r] = CloseUnheard => Answerer(r, sub)]
  /\ UNCHANGED <<runs, cur, wrote, reported, stopped, withdrawn, sub, answers>>

Answer(r) ==
  /\ cur = r /\ asking[r]
  /\ asking' = [asking EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<runs, cur, wrote, reported, stopped, withdrawn, sub, answers>>

Subscribe(s, a) ==
  /\ cur # 0 /\ sub[s] = 0
  /\ sub' = [sub EXCEPT ![s] = cur]
  /\ answers' = [answers EXCEPT ![s] = a]
  /\ UNCHANGED <<runs, cur, wrote, reported, stopped, withdrawn, asking>>

Leave(s) ==
  /\ sub[s] # 0
  /\ LET r == sub[s]
         left == [sub EXCEPT ![s] = 0]
     IN /\ sub' = left
        /\ asking' = IF CloseUnheard /\ ~Answerer(r, left) THEN [asking EXCEPT ![r] = FALSE] ELSE asking
  /\ UNCHANGED <<runs, cur, wrote, reported, stopped, withdrawn, answers>>

Stop(r) ==
  /\ cur = r /\ ~stopped[r]
  /\ stopped' = [stopped EXCEPT ![r] = TRUE]
  /\ IF (IF StoreAtStop THEN wrote[r] ELSE reported[r])
     THEN /\ asking' = IF CloseUnheard THEN [asking EXCEPT ![r] = FALSE] ELSE asking
          /\ UNCHANGED <<cur, sub, withdrawn>>
     ELSE /\ withdrawn' = [withdrawn EXCEPT ![r] = TRUE]
          /\ Over(r)
  /\ UNCHANGED <<runs, wrote, reported, answers>>

Abort(r) ==
  /\ cur = r
  /\ stopped' = [stopped EXCEPT ![r] = TRUE]
  /\ Over(r)
  /\ UNCHANGED <<runs, wrote, reported, withdrawn, answers>>

\* The run's fiber ends, its events all reported: done, halted or failed.
Finish(r) ==
  /\ cur = r /\ ~asking[r] /\ (wrote[r] => reported[r])
  /\ Over(r)
  /\ UNCHANGED <<runs, wrote, reported, stopped, withdrawn, answers>>

Next ==
  \/ Begin
  \/ \E r \in Runs : Write(r) \/ Report(r) \/ Ask(r) \/ Answer(r) \/ Stop(r) \/ Abort(r) \/ Finish(r)
  \/ \E s \in Subs, a \in BOOLEAN : Subscribe(s, a)
  \/ \E s \in Subs : Leave(s)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ runs \in 0..MaxRuns
  /\ cur \in 0..runs
  /\ sub \in [Subs -> 0..runs]
  /\ \A r \in Runs : asking[r] => cur = r

\* One run at a time, and a subscriber reads only the run in flight.
OneRun == \A s \in Subs : sub[s] \in {0, cur}

\* A withdrawn run left nothing in the store.
WithdrawnWroteNothing == \A r \in Runs : withdrawn[r] => ~wrote[r]

\* An open question is the run in flight's, unstopped, with one who answers subscribed to it.
NoQuestionUnheard == \A r \in Runs : asking[r] => cur = r /\ ~stopped[r] /\ Answerer(r, sub)

====
