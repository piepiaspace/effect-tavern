---- MODULE BackgroundCommit ----
EXTENDS Naturals, Sequences

(*
  Model-checks concurrent foreground mutations and background writers (`prepareMotifs`, and the
  keep lane running `prepareHandoff` or `prepareDream`) on a bounded story branch, with what the plan at the node
  opens (the story's policy over the card's pipeline): `offstage`, which motifs and the handoff are, and `dream`,
  which a closed offstage closes too (plan.ts).

  Run:
    everystate -workers auto packages/runtime/spec/BackgroundCommit.tla
    everystate -workers auto -config packages/runtime/spec/BackgroundCommitBroken.cfg packages/runtime/spec/BackgroundCommit.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/pipeline/stages/motifs.ts   : prepareMotifs, sameScene
  - packages/runtime/src/pipeline/stages/dreamer.ts  : prepareHandoff (story.handed), prepareDream (story.tried), sameScene
  - packages/runtime/src/context-engine/dream.ts     : planDream
  - packages/runtime/src/context-engine/notes.ts     : withoutTouched
  - packages/runtime/src/projection.ts               : resolveDeterministicWindow (the cut against the ceiling)
  - packages/runtime/src/budget.ts                   : windowBudget (prewarm / ceiling)
  - packages/runtime/src/story-turn.ts               : makeTurn (prepare, keep, pendingKeep, policyChanged, drop)
  - packages/runtime/src/plan.ts                     : offstage false => dream false -> SetPolicy's d => o
  - packages/server/src/library.ts                   : stories.patch (policy) and a card's update -> policyChanged

  Bounds:
  - Linear branch 1..MaxTurns (MaxTurns = 3, PrewarmAt = 2, SwapAt = 3, MaxSceneRev = 2).
  - Single representative note key K; foreground actions: LandTurn, AmendScene, UserSetNote, DropSubtree, SetPolicy.
  - Background writers: prepareMotifs (cancelled by LandTurn/Drop and by a policy closing `offstage`); the keep lane
    (single-flight, one job at a time: a handoff when the window needs one and offstage is open, else a dream when the
    story dreams; NOT cancelled by LandTurn, cancelled by Drop when its base is dropped, a handoff by a policy closing
    `offstage` at its node, and a dream by one closing `dream`).
*)

CONSTANTS
  MaxTurns,
  PrewarmAt,
  SwapAt,
  MaxSceneRev,
  CheckSameSceneOnKeep,  \* TRUE: dreamer.ts checks sameScene before commit; FALSE: pre-fix bug
  RetriggerPendingKeep,  \* TRUE: story-turn.ts remembers pendingKeep while a job runs; FALSE: pre-fix bug
  CancelOnClose          \* TRUE: a policy closing a stage ends the background work of it in flight; FALSE: bug

VARIABLES
  head,                  \* 0..MaxTurns: current branch tip (active nodes are 1..head)
  sceneRev,              \* [1..MaxTurns -> 0..MaxSceneRev]: 0 if absent, >= 1 if live; bumped by AmendScene
  noteVal,               \* [1..MaxTurns -> {"none", "user", "dream"}]: note key K written at each node
  hasMotifs,             \* [1..MaxTurns -> BOOLEAN]: machine motifs committed on node
  dreamt,                \* [1..MaxTurns -> BOOLEAN]: dreamt flag on node
  tried,                 \* [1..MaxTurns -> BOOLEAN]: story.tried membership (dreams)
  handed,                \* [1..MaxTurns -> BOOLEAN]: story.handed membership (handoffs)
  handoffAt,             \* 0..MaxTurns: latest node holding a committed prose handoff (0 = none)
  dreamingOn,            \* BOOLEAN: the plan at the node opens `dream` (the story's policy over the card's)
  offstageOn,            \* BOOLEAN: the plan at the node opens `offstage`: motifs and the handoff

  mfActive,              \* BOOLEAN: prepareMotifs fiber in flight
  mfNode,                \* 0..MaxTurns: target node of in-flight prepareMotifs
  mfSnapRev,             \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..mfNode

  keepKind,              \* {"none", "handoff", "dream"}: the keep lane's job in flight
  keepBase,              \* 0..MaxTurns: target node of the job in flight
  keepSnapRev,           \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..keepBase
  keepUserTouched,       \* BOOLEAN: whether UserSetNote touched key K on 1..keepBase while a dream runs

  pendingKeep,           \* 0..MaxTurns: node remembered for the keep lane once its job ends (0 = none)
  prewarmCrossed,        \* BOOLEAN: a turn landed at >= PrewarmAt without a handoff and is still live
  deferred,              \* BOOLEAN: ghost: offstage was closed over a crossed prewarm, so its handoff is the next turn's

  staleMotifsCommit,     \* BOOLEAN: error flag if prepareMotifs committed against a stale scene
  staleKeepCommit,       \* BOOLEAN: error flag if a keep job committed against a stale scene
  lostUserNoteEdit,      \* BOOLEAN: error flag if prepareDream overwrote a concurrent user note edit
  closedCommit,          \* BOOLEAN: error flag if background work committed after the plan at its node closed it
  orphanWrite            \* BOOLEAN: error flag if any background writer committed to a dropped node

vars == <<
  head, sceneRev, noteVal, hasMotifs, dreamt, tried, handed, handoffAt, dreamingOn, offstageOn,
  mfActive, mfNode, mfSnapRev,
  keepKind, keepBase, keepSnapRev, keepUserTouched,
  pendingKeep, prewarmCrossed, deferred,
  staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit, orphanWrite
>>

Nodes == 1..MaxTurns
Kinds == {"none", "handoff", "dream"}
ZeroRev == [i \in Nodes |-> 0]
ZeroBool == [i \in Nodes |-> FALSE]
ZeroNote == [i \in Nodes |-> "none"]

SnapRevTo(n) == [i \in Nodes |-> IF i <= n THEN sceneRev[i] ELSE 0]

SameSceneUpTo(n, snap) ==
  n >= 1 /\ n <= head /\ \A i \in 1..n : sceneRev[i] = snap[i]

RECURSIVE EffectiveNoteRec(_)
EffectiveNoteRec(k) ==
  IF k = 0 THEN "none"
  ELSE IF noteVal[k] /= "none" THEN noteVal[k]
  ELSE EffectiveNoteRec(k - 1)

EffectiveNote(k) == EffectiveNoteRec(k)

NeedsPrewarm(h, ho) == h >= PrewarmAt /\ ho = 0

(* story-turn.ts keep(n): a handoff first when the window needs one, none was tried at n and offstage is open
   (dreamer.ts prepareHandoff), else a dream when the story dreams and enough happened (wantDream), else nothing. *)
Pick(n, wantDream, ho, hd, on, off) ==
  IF n = 0 THEN "none"
  ELSE IF NeedsPrewarm(n, ho) /\ ~hd[n] /\ off THEN "handoff"
  ELSE IF wantDream /\ on THEN "dream"
  ELSE "none"

Init ==
  /\ head = 0
  /\ sceneRev = ZeroRev
  /\ noteVal = ZeroNote
  /\ hasMotifs = ZeroBool
  /\ dreamt = ZeroBool
  /\ tried = ZeroBool
  /\ handed = ZeroBool
  /\ handoffAt = 0
  /\ offstageOn \in BOOLEAN
  /\ dreamingOn \in BOOLEAN
  /\ dreamingOn => offstageOn
  /\ mfActive = FALSE
  /\ mfNode = 0
  /\ mfSnapRev = ZeroRev
  /\ keepKind = "none"
  /\ keepBase = 0
  /\ keepSnapRev = ZeroRev
  /\ keepUserTouched = FALSE
  /\ pendingKeep = 0
  /\ prewarmCrossed = FALSE
  /\ deferred = FALSE
  /\ staleMotifsCommit = FALSE
  /\ staleKeepCommit = FALSE
  /\ lostUserNoteEdit = FALSE
  /\ closedCommit = FALSE
  /\ orphanWrite = FALSE

(*
  Foreground: LandTurn(wantDream, startMf)
  Models story-turn.ts end(): lands a new node at head + 1, cancels any in-flight prepareMotifs, optionally starts
  prepareMotifs on the new node (never with offstage closed), and calls keep(newHead): with the lane idle it starts the job Pick chooses; with a
  job in flight it remembers newHead (latest wins) and never cancels that job.
*)
LandTurn(wantDream, startMf) ==
  /\ head < MaxTurns
  /\ LET
       newHead == head + 1
       newRev == [sceneRev EXCEPT ![newHead] = 1]
       needPre == NeedsPrewarm(newHead, handoffAt)
       idle == keepKind = "none"
       kind == Pick(newHead, wantDream, handoffAt, [handed EXCEPT ![newHead] = FALSE], dreamingOn, offstageOn)
       mf == startMf /\ offstageOn
       startNow == idle /\ kind /= "none"
       snapNew == [i \in Nodes |-> IF i <= newHead THEN newRev[i] ELSE 0]
     IN
       /\ head' = newHead
       /\ sceneRev' = newRev
       /\ noteVal' = [noteVal EXCEPT ![newHead] = "none"]
       /\ hasMotifs' = [hasMotifs EXCEPT ![newHead] = FALSE]
       /\ dreamt' = [dreamt EXCEPT ![newHead] = FALSE]
       /\ tried' = [tried EXCEPT ![newHead] = startNow /\ kind = "dream"]
       /\ handed' = [handed EXCEPT ![newHead] = startNow /\ kind = "handoff"]
       /\ mfActive' = mf
       /\ mfNode' = IF mf THEN newHead ELSE 0
       /\ mfSnapRev' = IF mf THEN snapNew ELSE ZeroRev
       /\ keepKind' = IF startNow THEN kind ELSE keepKind
       /\ keepBase' = IF startNow THEN newHead ELSE keepBase
       /\ keepSnapRev' = IF startNow THEN snapNew ELSE keepSnapRev
       /\ keepUserTouched' = IF startNow THEN FALSE ELSE keepUserTouched
       /\ pendingKeep' = IF ~idle /\ RetriggerPendingKeep THEN newHead ELSE pendingKeep
       /\ prewarmCrossed' = (prewarmCrossed \/ needPre)
       /\ deferred' = (~offstageOn /\ (prewarmCrossed \/ needPre))
       /\ UNCHANGED <<handoffAt, dreamingOn, offstageOn, staleMotifsCommit, staleKeepCommit, lostUserNoteEdit,
                      closedCommit, orphanWrite>>

(*
  Foreground: AmendScene(n)
  Models polish / record / setField amending an existing node n in 1..head: bumps sceneRev[n] (invalidating any
  in-flight motifs pass or keep job whose path contains n). When a prewarmed branch is amended while a job is in
  flight, remembers head for the lane (as a stage rerun's end calls keep(prepareAt)).
*)
AmendScene(n) ==
  /\ n \in 1..head
  /\ sceneRev[n] < MaxSceneRev
  /\ sceneRev' = [sceneRev EXCEPT ![n] = @ + 1]
  /\ hasMotifs' = [i \in Nodes |-> IF i >= n THEN FALSE ELSE hasMotifs[i]]
  /\ pendingKeep' =
       IF RetriggerPendingKeep /\ prewarmCrossed /\ handoffAt = 0 /\ keepKind /= "none" /\ pendingKeep = 0
       THEN head
       ELSE pendingKeep
  /\ UNCHANGED <<
       head, noteVal, dreamt, tried, handed, handoffAt, dreamingOn, offstageOn,
       mfActive, mfNode, mfSnapRev,
       keepKind, keepBase, keepSnapRev, keepUserTouched,
       prewarmCrossed, deferred,
       staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit, orphanWrite
     >>

(*
  Foreground: UserSetNote(n)
  Models session.setNote on node n in 1..head: writes key K without bumping sceneRev.
  Marks keepUserTouched when a dream runs and n <= keepBase so withoutTouched protects the user's edit.
*)
UserSetNote(n) ==
  /\ n \in 1..head
  /\ noteVal[n] /= "user"
  /\ noteVal' = [noteVal EXCEPT ![n] = "user"]
  /\ keepUserTouched' = IF keepKind = "dream" /\ n <= keepBase THEN TRUE ELSE keepUserTouched
  /\ UNCHANGED <<
       head, sceneRev, hasMotifs, dreamt, tried, handed, handoffAt, dreamingOn, offstageOn,
       mfActive, mfNode, mfSnapRev,
       keepKind, keepBase, keepSnapRev,
       pendingKeep, prewarmCrossed, deferred,
       staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit, orphanWrite
     >>

(*
  Foreground: DropSubtree(k)
  Models story-turn.ts drop(k): removes nodes k..head, cancels prepareMotifs, forgets a dropped pendingKeep, and cancels
  the keep job iff keepBase >= k (cancelKeep also forgets what was remembered).
*)
DropSubtree(k) ==
  /\ k \in 1..head
  /\ LET
       dropKeep == keepKind /= "none" /\ keepBase >= k
       newHandoff == IF handoffAt >= k THEN 0 ELSE handoffAt
       newPending == IF dropKeep \/ pendingKeep >= k THEN 0 ELSE pendingKeep
     IN
       /\ head' = k - 1
       /\ sceneRev' = [i \in Nodes |-> IF i >= k THEN 0 ELSE sceneRev[i]]
       /\ noteVal' = [i \in Nodes |-> IF i >= k THEN "none" ELSE noteVal[i]]
       /\ hasMotifs' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE hasMotifs[i]]
       /\ dreamt' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE dreamt[i]]
       /\ tried' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE tried[i]]
       /\ handed' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE handed[i]]
       /\ handoffAt' = newHandoff
       /\ mfActive' = FALSE
       /\ mfNode' = 0
       /\ mfSnapRev' = ZeroRev
       /\ keepKind' = IF dropKeep THEN "none" ELSE keepKind
       /\ keepBase' = IF dropKeep THEN 0 ELSE keepBase
       /\ keepSnapRev' = IF dropKeep THEN ZeroRev ELSE keepSnapRev
       /\ keepUserTouched' = IF dropKeep THEN FALSE ELSE keepUserTouched
       /\ pendingKeep' = newPending
       /\ prewarmCrossed' = FALSE
       /\ deferred' = FALSE
       /\ UNCHANGED <<dreamingOn, offstageOn, staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit,
                      orphanWrite>>

(*
  Foreground: SetPolicy(d, o)
  Models library.ts stories.patch({policy}) and a card's update, each followed by story-turn.ts policyChanged(): the
  plan at the node now opens `dream` as d and `offstage` as o (d => o: a closed offstage closes dream, plan.ts).
  Background work the plan no longer opens ends now, unwritten: motifs and a handoff when offstage closes, a dream when
  dream does (its node leaves handed or tried, as an interrupted job's does). A keep job so ended checks the remembered
  node at once, for what it may still need.
*)
SetPolicy(d, o) ==
  /\ d => o
  /\ <<d, o>> /= <<dreamingOn, offstageOn>>
  /\ dreamingOn' = d
  /\ offstageOn' = o
  /\ LET
       stopMf == CancelOnClose /\ mfActive /\ ~o
       stop == CancelOnClose /\ ((keepKind = "dream" /\ ~d) \/ (keepKind = "handoff" /\ ~o))
       handedC == IF stop /\ keepKind = "handoff" THEN [handed EXCEPT ![keepBase] = FALSE] ELSE handed
       triedC == IF stop /\ keepKind = "dream" THEN [tried EXCEPT ![keepBase] = FALSE] ELSE tried
       next == IF stop /\ pendingKeep >= 1 /\ pendingKeep <= head THEN pendingKeep ELSE 0
       kind == Pick(next, FALSE, handoffAt, handedC, d, o)
       start == stop /\ kind /= "none"
     IN
       /\ mfActive' = IF stopMf THEN FALSE ELSE mfActive
       /\ mfNode' = IF stopMf THEN 0 ELSE mfNode
       /\ mfSnapRev' = IF stopMf THEN ZeroRev ELSE mfSnapRev
       /\ keepKind' = IF stop THEN kind ELSE keepKind
       /\ keepBase' = IF start THEN next ELSE IF stop THEN 0 ELSE keepBase
       /\ keepSnapRev' = IF start THEN SnapRevTo(next) ELSE IF stop THEN ZeroRev ELSE keepSnapRev
       /\ keepUserTouched' = IF stop THEN FALSE ELSE keepUserTouched
       /\ handed' = IF start THEN [handedC EXCEPT ![next] = TRUE] ELSE handedC
       /\ tried' = triedC
       /\ pendingKeep' = IF stop THEN 0 ELSE pendingKeep
       /\ deferred' = (deferred \/ (~o /\ prewarmCrossed))
       /\ UNCHANGED <<
            head, sceneRev, noteVal, hasMotifs, dreamt, handoffAt,
            prewarmCrossed,
            staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit, orphanWrite
          >>

(*
  Background: MotifsCommit
  Models motifs.ts prepareMotifs commit: checks sameScene across 1..mfNode before writing; it reads no policy there
  (a closed offstage cancels it instead).
*)
MotifsCommit ==
  /\ mfActive
  /\ LET
       live == mfNode >= 1 /\ mfNode <= head
       fresh == SameSceneUpTo(mfNode, mfSnapRev)
     IN
       /\ hasMotifs' = IF fresh THEN [hasMotifs EXCEPT ![mfNode] = TRUE] ELSE hasMotifs
       /\ orphanWrite' = (orphanWrite \/ (fresh /\ ~live))
       /\ staleMotifsCommit' = (staleMotifsCommit \/ (fresh /\ ~SameSceneUpTo(mfNode, mfSnapRev)))
       /\ closedCommit' = (closedCommit \/ (fresh /\ ~offstageOn))
       /\ mfActive' = FALSE
       /\ mfNode' = 0
       /\ mfSnapRev' = ZeroRev
       /\ UNCHANGED <<
            head, sceneRev, noteVal, dreamt, tried, handed, handoffAt, dreamingOn, offstageOn,
            keepKind, keepBase, keepSnapRev, keepUserTouched,
            pendingKeep, prewarmCrossed, deferred,
            staleKeepCommit, lostUserNoteEdit
          >>

(*
  Background: KeepCommit(wantDream)
  Models dreamer.ts prepareHandoff / prepareDream commit + story-turn.ts single-flight drain of pendingKeep.
  - Checks node existence (log.nodes.has(base)).
  - When CheckSameSceneOnKeep = TRUE, checks SameSceneUpTo(keepBase, keepSnapRev); on a stale scene, aborts cleanly
    and deletes keepBase from handed / tried.
  - A handoff writes handoffAt only, reading no policy at its commit (a closed offstage cancels it instead); a dream
    re-reads the plan (dreamer.ts `dreams`) and writes the note (respecting withoutTouched) and dreamt.
  - On exit, the remembered node (or, after a handoff, its own node, for the dream it went ahead of) is kept next.
*)
KeepCommit(wantDream) ==
  /\ keepKind /= "none"
  /\ LET
       isHandoff == keepKind = "handoff"
       live == keepBase >= 1 /\ keepBase <= head
       fresh == SameSceneUpTo(keepBase, keepSnapRev)
       allowed == isHandoff \/ dreamingOn \/ ~CancelOnClose
       doCommit == live /\ (~CheckSameSceneOnKeep \/ fresh) /\ allowed
       canWriteNote == doCommit /\ ~isHandoff /\ ~keepUserTouched
       newNoteVal == IF canWriteNote THEN [noteVal EXCEPT ![keepBase] = "dream"] ELSE noteVal
       newDreamt == IF doCommit /\ ~isHandoff THEN [dreamt EXCEPT ![keepBase] = TRUE] ELSE dreamt
       newHandoff == IF doCommit /\ isHandoff /\ keepBase > handoffAt THEN keepBase ELSE handoffAt
       newPrewarmCrossed == IF newHandoff > 0 THEN FALSE ELSE prewarmCrossed
       retry == ~doCommit /\ live
       handedAfter == IF retry /\ isHandoff THEN [handed EXCEPT ![keepBase] = FALSE] ELSE handed
       triedAfter == IF retry /\ ~isHandoff THEN [tried EXCEPT ![keepBase] = FALSE] ELSE tried
       remembered == pendingKeep >= 1 /\ pendingKeep <= head
       next == IF remembered THEN pendingKeep ELSE IF isHandoff /\ live THEN keepBase ELSE 0
       kind == Pick(next, wantDream, newHandoff, handedAfter, dreamingOn, offstageOn)
       start == kind /= "none"
     IN
       /\ noteVal' = newNoteVal
       /\ dreamt' = newDreamt
       /\ handoffAt' = newHandoff
       /\ handed' = IF start /\ kind = "handoff" THEN [handedAfter EXCEPT ![next] = TRUE] ELSE handedAfter
       /\ tried' = IF start /\ kind = "dream" THEN [triedAfter EXCEPT ![next] = TRUE] ELSE triedAfter
       /\ prewarmCrossed' = newPrewarmCrossed
       /\ deferred' = (deferred /\ newPrewarmCrossed)
       /\ orphanWrite' = (orphanWrite \/ (doCommit /\ ~live))
       /\ staleKeepCommit' = (staleKeepCommit \/ (doCommit /\ ~fresh))
       /\ lostUserNoteEdit' = (lostUserNoteEdit \/ (canWriteNote /\ keepUserTouched))
       /\ closedCommit' = (closedCommit \/ (doCommit /\ IF isHandoff THEN ~offstageOn ELSE ~dreamingOn))
       /\ keepKind' = kind
       /\ keepBase' = IF start THEN next ELSE 0
       /\ keepSnapRev' = IF start THEN SnapRevTo(next) ELSE ZeroRev
       /\ keepUserTouched' = FALSE
       /\ pendingKeep' = 0
       /\ UNCHANGED <<head, sceneRev, hasMotifs, dreamingOn, offstageOn, mfActive, mfNode, mfSnapRev, staleMotifsCommit>>

Next ==
  \/ \E wd \in BOOLEAN, sm \in BOOLEAN : LandTurn(wd, sm)
  \/ \E n \in Nodes : AmendScene(n)
  \/ \E n \in Nodes : UserSetNote(n)
  \/ \E k \in Nodes : DropSubtree(k)
  \/ \E d, o \in BOOLEAN : SetPolicy(d, o)
  \/ MotifsCommit
  \/ \E wd \in BOOLEAN : KeepCommit(wd)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ head \in 0..MaxTurns
  /\ sceneRev \in [Nodes -> 0..MaxSceneRev]
  /\ noteVal \in [Nodes -> {"none", "user", "dream"}]
  /\ hasMotifs \in [Nodes -> BOOLEAN]
  /\ dreamt \in [Nodes -> BOOLEAN]
  /\ tried \in [Nodes -> BOOLEAN]
  /\ handed \in [Nodes -> BOOLEAN]
  /\ handoffAt \in 0..MaxTurns
  /\ dreamingOn \in BOOLEAN
  /\ offstageOn \in BOOLEAN
  /\ dreamingOn => offstageOn
  /\ mfActive \in BOOLEAN
  /\ mfNode \in 0..MaxTurns
  /\ mfSnapRev \in [Nodes -> 0..MaxSceneRev]
  /\ keepKind \in Kinds
  /\ keepBase \in 0..MaxTurns
  /\ keepSnapRev \in [Nodes -> 0..MaxSceneRev]
  /\ keepUserTouched \in BOOLEAN
  /\ pendingKeep \in 0..MaxTurns
  /\ prewarmCrossed \in BOOLEAN
  /\ deferred \in BOOLEAN
  /\ staleMotifsCommit \in BOOLEAN
  /\ staleKeepCommit \in BOOLEAN
  /\ lostUserNoteEdit \in BOOLEAN
  /\ closedCommit \in BOOLEAN
  /\ orphanWrite \in BOOLEAN

NoLostUserNoteEdit ==
  /\ ~lostUserNoteEdit
  /\ \A i \in 1..head : noteVal[i] = "user" => EffectiveNote(i) = "user"

NoStaleSceneMotifsCommit ==
  ~staleMotifsCommit

NoStaleSceneKeepCommit ==
  ~staleKeepCommit

(* No background work commits once the plan at its node has closed it: motifs and a handoff with offstage closed, a
   dream with dream closed. *)
NoCommitWhileClosed ==
  ~closedCommit

NoOrphanWriteAfterDrop ==
  /\ ~orphanWrite
  /\ handoffAt <= head
  /\ \A i \in (head + 1)..MaxTurns :
       /\ sceneRev[i] = 0
       /\ noteVal[i] = "none"
       /\ ~hasMotifs[i]
       /\ ~dreamt[i]
       /\ ~tried[i]
       /\ ~handed[i]

(* The window that crossed its prewarm mark gets its handoff, dreaming or not, while offstage is open: one that
   offstage closed over is the next turn's to take. *)
NoPendingPrewarmLost ==
  (prewarmCrossed /\ offstageOn /\ ~deferred) => (handoffAt > 0 \/ keepKind /= "none" \/ pendingKeep > 0)

====
