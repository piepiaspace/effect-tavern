---- MODULE BackgroundCommit ----
EXTENDS Naturals, Sequences

(*
  Model-checks concurrent foreground mutations and background writers (`prepareMotifs`, and the
  keep lane running `prepareDream`) on a bounded story branch, with what the plan at the node opens (the story's
  policy over the card's pipeline): `offstage`, which motifs are, and `dream`, which a closed offstage closes too
  (plan.ts). The recent transcript's cut (projection.ts `resolveDeterministicWindow`) writes nothing and runs no
  background work, so it has no part here.

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/BackgroundCommit.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/BackgroundCommitBroken.cfg packages/runtime/spec/BackgroundCommit.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/pipeline/stages/motifs.ts   : prepareMotifs, sameScene
  - packages/runtime/src/pipeline/stages/dreamer.ts  : prepareDream (story.tried), sameScene
  - packages/runtime/src/context-engine/dream.ts     : planDream
  - packages/runtime/src/context-engine/notes.ts     : withoutTouched
  - packages/runtime/src/story-turn.ts               : makeTurn (prepare, keep, pendingKeep, policyChanged, drop)
  - packages/runtime/src/plan.ts                     : offstage false => dream false -> SetPolicy's d => o
  - packages/server/src/library.ts                   : stories.patch (policy) and a card's update -> policyChanged

  Bounds:
  - Linear branch 1..MaxTurns (MaxTurns = 3, MaxSceneRev = 2).
  - Single representative note key K; foreground actions: LandTurn, AmendScene, UserSetNote, DropSubtree, SetPolicy.
  - Background writers: prepareMotifs (cancelled by LandTurn/Drop and by a policy closing `offstage`); the keep lane
    (single-flight, one dream at a time when the story dreams; NOT cancelled by LandTurn, cancelled by Drop when its
    base is dropped and by a policy closing `dream` at its node). A dream that covered only part of the turns due goes
    on from its own node (story-turn.ts `advanced`), unless a node was remembered meanwhile.
*)

CONSTANTS
  MaxTurns,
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
  dreamingOn,            \* BOOLEAN: the plan at the node opens `dream` (the story's policy over the card's)
  offstageOn,            \* BOOLEAN: the plan at the node opens `offstage`: motifs

  mfActive,              \* BOOLEAN: prepareMotifs fiber in flight
  mfNode,                \* 0..MaxTurns: target node of in-flight prepareMotifs
  mfSnapRev,             \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..mfNode

  keepKind,              \* {"none", "dream"}: the keep lane's job in flight
  keepBase,              \* 0..MaxTurns: target node of the job in flight
  keepSnapRev,           \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..keepBase
  keepUserTouched,       \* BOOLEAN: whether UserSetNote touched key K on 1..keepBase while a dream runs

  pendingKeep,           \* 0..MaxTurns: node remembered for the keep lane once its job ends (0 = none)
  owedAt,                \* 0..MaxTurns: ghost: the latest node that landed while the lane was busy, not yet checked

  staleMotifsCommit,     \* BOOLEAN: error flag if prepareMotifs committed against a stale scene
  staleKeepCommit,       \* BOOLEAN: error flag if a keep job committed against a stale scene
  lostUserNoteEdit,      \* BOOLEAN: error flag if prepareDream overwrote a concurrent user note edit
  closedCommit,          \* BOOLEAN: error flag if background work committed after the plan at its node closed it
  orphanWrite            \* BOOLEAN: error flag if any background writer committed to a dropped node

vars == <<
  head, sceneRev, noteVal, hasMotifs, dreamt, tried, dreamingOn, offstageOn,
  mfActive, mfNode, mfSnapRev,
  keepKind, keepBase, keepSnapRev, keepUserTouched,
  pendingKeep, owedAt,
  staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit, orphanWrite
>>

Nodes == 1..MaxTurns
Kinds == {"none", "dream"}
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

(* story-turn.ts keep(n): a dream when the story dreams at n and enough happened (dreamer.ts prepareDream, wantDream),
   else nothing. *)
Pick(n, wantDream, on) ==
  IF n /= 0 /\ wantDream /\ on THEN "dream" ELSE "none"

Init ==
  /\ head = 0
  /\ sceneRev = ZeroRev
  /\ noteVal = ZeroNote
  /\ hasMotifs = ZeroBool
  /\ dreamt = ZeroBool
  /\ tried = ZeroBool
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
  /\ owedAt = 0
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
       idle == keepKind = "none"
       kind == Pick(newHead, wantDream, dreamingOn)
       mf == startMf /\ offstageOn
       startNow == idle /\ kind /= "none"
       snapNew == [i \in Nodes |-> IF i <= newHead THEN newRev[i] ELSE 0]
     IN
       /\ head' = newHead
       /\ sceneRev' = newRev
       /\ noteVal' = [noteVal EXCEPT ![newHead] = "none"]
       /\ hasMotifs' = [hasMotifs EXCEPT ![newHead] = FALSE]
       /\ dreamt' = [dreamt EXCEPT ![newHead] = FALSE]
       /\ tried' = [tried EXCEPT ![newHead] = startNow]
       /\ mfActive' = mf
       /\ mfNode' = IF mf THEN newHead ELSE 0
       /\ mfSnapRev' = IF mf THEN snapNew ELSE ZeroRev
       /\ keepKind' = IF startNow THEN kind ELSE keepKind
       /\ keepBase' = IF startNow THEN newHead ELSE keepBase
       /\ keepSnapRev' = IF startNow THEN snapNew ELSE keepSnapRev
       /\ keepUserTouched' = IF startNow THEN FALSE ELSE keepUserTouched
       /\ pendingKeep' = IF ~idle /\ RetriggerPendingKeep THEN newHead ELSE pendingKeep
       /\ owedAt' = IF idle THEN owedAt ELSE newHead
       /\ UNCHANGED <<dreamingOn, offstageOn, staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit,
                      orphanWrite>>

(*
  Foreground: AmendScene(n)
  Models polish / record / setField amending an existing node n in 1..head: bumps sceneRev[n] (invalidating any
  in-flight motifs pass or keep job whose path contains n).
*)
AmendScene(n) ==
  /\ n \in 1..head
  /\ sceneRev[n] < MaxSceneRev
  /\ sceneRev' = [sceneRev EXCEPT ![n] = @ + 1]
  /\ hasMotifs' = [i \in Nodes |-> IF i >= n THEN FALSE ELSE hasMotifs[i]]
  /\ UNCHANGED <<
       head, noteVal, dreamt, tried, dreamingOn, offstageOn,
       mfActive, mfNode, mfSnapRev,
       keepKind, keepBase, keepSnapRev, keepUserTouched,
       pendingKeep, owedAt,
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
       head, sceneRev, hasMotifs, dreamt, tried, dreamingOn, offstageOn,
       mfActive, mfNode, mfSnapRev,
       keepKind, keepBase, keepSnapRev,
       pendingKeep, owedAt,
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
       newPending == IF dropKeep \/ pendingKeep >= k THEN 0 ELSE pendingKeep
     IN
       /\ head' = k - 1
       /\ sceneRev' = [i \in Nodes |-> IF i >= k THEN 0 ELSE sceneRev[i]]
       /\ noteVal' = [i \in Nodes |-> IF i >= k THEN "none" ELSE noteVal[i]]
       /\ hasMotifs' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE hasMotifs[i]]
       /\ dreamt' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE dreamt[i]]
       /\ tried' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE tried[i]]
       /\ mfActive' = FALSE
       /\ mfNode' = 0
       /\ mfSnapRev' = ZeroRev
       /\ keepKind' = IF dropKeep THEN "none" ELSE keepKind
       /\ keepBase' = IF dropKeep THEN 0 ELSE keepBase
       /\ keepSnapRev' = IF dropKeep THEN ZeroRev ELSE keepSnapRev
       /\ keepUserTouched' = IF dropKeep THEN FALSE ELSE keepUserTouched
       /\ pendingKeep' = newPending
       /\ owedAt' = IF dropKeep \/ owedAt >= k THEN 0 ELSE owedAt
       /\ UNCHANGED <<dreamingOn, offstageOn, staleMotifsCommit, staleKeepCommit, lostUserNoteEdit, closedCommit,
                      orphanWrite>>

(*
  Foreground: SetPolicy(d, o)
  Models library.ts stories.patch({policy}) and a card's update, each followed by story-turn.ts policyChanged(): the
  plan at the node now opens `dream` as d and `offstage` as o (d => o: a closed offstage closes dream, plan.ts).
  Background work the plan no longer opens ends now, unwritten: motifs when offstage closes, a dream when dream does
  (its node leaves tried, as an interrupted job's does). A dream so ended checks the remembered node at once, which
  under the same plan needs no dream either: the lane goes idle and the node is checked.
*)
SetPolicy(d, o) ==
  /\ d => o
  /\ <<d, o>> /= <<dreamingOn, offstageOn>>
  /\ dreamingOn' = d
  /\ offstageOn' = o
  /\ LET
       stopMf == CancelOnClose /\ mfActive /\ ~o
       stop == CancelOnClose /\ keepKind = "dream" /\ ~d
     IN
       /\ mfActive' = IF stopMf THEN FALSE ELSE mfActive
       /\ mfNode' = IF stopMf THEN 0 ELSE mfNode
       /\ mfSnapRev' = IF stopMf THEN ZeroRev ELSE mfSnapRev
       /\ keepKind' = IF stop THEN "none" ELSE keepKind
       /\ keepBase' = IF stop THEN 0 ELSE keepBase
       /\ keepSnapRev' = IF stop THEN ZeroRev ELSE keepSnapRev
       /\ keepUserTouched' = IF stop THEN FALSE ELSE keepUserTouched
       /\ tried' = IF stop THEN [tried EXCEPT ![keepBase] = FALSE] ELSE tried
       /\ pendingKeep' = IF stop THEN 0 ELSE pendingKeep
       /\ owedAt' = IF stop THEN 0 ELSE owedAt
       /\ UNCHANGED <<
            head, sceneRev, noteVal, hasMotifs, dreamt,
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
            head, sceneRev, noteVal, dreamt, tried, dreamingOn, offstageOn,
            keepKind, keepBase, keepSnapRev, keepUserTouched,
            pendingKeep, owedAt,
            staleKeepCommit, lostUserNoteEdit
          >>

(*
  Background: KeepCommit(wantDream, more)
  Models dreamer.ts prepareDream commit + story-turn.ts single-flight drain of pendingKeep.
  - Checks node existence (log.nodes.has(base)).
  - When CheckSameSceneOnKeep = TRUE, checks SameSceneUpTo(keepBase, keepSnapRev); on a stale scene, aborts cleanly
    and deletes keepBase from tried.
  - Re-reads the plan (dreamer.ts `dreams`) and writes the note (respecting withoutTouched) and dreamt.
  - On exit, the remembered node is kept next; with none, a dream that covered only part of what was due (`more`:
    story-turn.ts `advanced`) goes on from its own node. Either way the node owed a check has had it.
*)
KeepCommit(wantDream, more) ==
  /\ keepKind /= "none"
  /\ LET
       live == keepBase >= 1 /\ keepBase <= head
       fresh == SameSceneUpTo(keepBase, keepSnapRev)
       allowed == dreamingOn \/ ~CancelOnClose
       doCommit == live /\ (~CheckSameSceneOnKeep \/ fresh) /\ allowed
       canWriteNote == doCommit /\ ~keepUserTouched
       newNoteVal == IF canWriteNote THEN [noteVal EXCEPT ![keepBase] = "dream"] ELSE noteVal
       newDreamt == IF doCommit THEN [dreamt EXCEPT ![keepBase] = TRUE] ELSE dreamt
       retry == ~doCommit /\ live
       triedAfter == IF retry THEN [tried EXCEPT ![keepBase] = FALSE] ELSE tried
       remembered == pendingKeep >= 1 /\ pendingKeep <= head
       next == IF remembered THEN pendingKeep ELSE IF more /\ doCommit THEN keepBase ELSE 0
       kind == Pick(next, wantDream, dreamingOn)
       start == kind /= "none"
     IN
       /\ noteVal' = newNoteVal
       /\ dreamt' = newDreamt
       /\ tried' = IF start THEN [triedAfter EXCEPT ![next] = TRUE] ELSE triedAfter
       /\ orphanWrite' = (orphanWrite \/ (doCommit /\ ~live))
       /\ staleKeepCommit' = (staleKeepCommit \/ (doCommit /\ ~fresh))
       /\ lostUserNoteEdit' = (lostUserNoteEdit \/ (canWriteNote /\ keepUserTouched))
       /\ closedCommit' = (closedCommit \/ (doCommit /\ ~dreamingOn))
       /\ keepKind' = kind
       /\ keepBase' = IF start THEN next ELSE 0
       /\ keepSnapRev' = IF start THEN SnapRevTo(next) ELSE ZeroRev
       /\ keepUserTouched' = FALSE
       /\ pendingKeep' = 0
       /\ owedAt' = IF remembered THEN 0 ELSE owedAt
       /\ UNCHANGED <<head, sceneRev, hasMotifs, dreamingOn, offstageOn, mfActive, mfNode, mfSnapRev, staleMotifsCommit>>

Next ==
  \/ \E wd \in BOOLEAN, sm \in BOOLEAN : LandTurn(wd, sm)
  \/ \E n \in Nodes : AmendScene(n)
  \/ \E n \in Nodes : UserSetNote(n)
  \/ \E k \in Nodes : DropSubtree(k)
  \/ \E d, o \in BOOLEAN : SetPolicy(d, o)
  \/ MotifsCommit
  \/ \E wd, more \in BOOLEAN : KeepCommit(wd, more)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ head \in 0..MaxTurns
  /\ sceneRev \in [Nodes -> 0..MaxSceneRev]
  /\ noteVal \in [Nodes -> {"none", "user", "dream"}]
  /\ hasMotifs \in [Nodes -> BOOLEAN]
  /\ dreamt \in [Nodes -> BOOLEAN]
  /\ tried \in [Nodes -> BOOLEAN]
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
  /\ owedAt \in 0..MaxTurns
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

(* No background work commits once the plan at its node has closed it: motifs with offstage closed, a dream with
   dream closed. *)
NoCommitWhileClosed ==
  ~closedCommit

NoOrphanWriteAfterDrop ==
  /\ ~orphanWrite
  /\ \A i \in (head + 1)..MaxTurns :
       /\ sceneRev[i] = 0
       /\ noteVal[i] = "none"
       /\ ~hasMotifs[i]
       /\ ~dreamt[i]
       /\ ~tried[i]

(* A turn that lands while a dream runs is checked once the lane frees: the lane never goes idle owing a node. *)
NoKeepTriggerLost ==
  keepKind = "none" => owedAt = 0

====
