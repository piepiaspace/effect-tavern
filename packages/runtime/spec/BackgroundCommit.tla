---- MODULE BackgroundCommit ----
EXTENDS Naturals, Sequences

(*
  Model-checks concurrent foreground mutations and background writers
  (`prepareNotebook` and `prepareDream`) on a bounded story branch.

  Run:
    everystate -workers auto packages/runtime/spec/BackgroundCommit.tla
    everystate -workers auto -config packages/runtime/spec/BackgroundCommitBroken.cfg packages/runtime/spec/BackgroundCommit.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/pipeline/stages/director.ts : prepareNotebook, sameScene
  - packages/runtime/src/pipeline/stages/dreamer.ts  : prepareDream, sameScene, story.tried
  - packages/runtime/src/context-engine/dream.ts     : planDream
  - packages/runtime/src/context-engine/notes.ts     : withoutTouched
  - packages/runtime/src/history.ts                  : resolveWindow (prewarm / swapCeiling)
  - packages/server/src/turn.ts                      : makeTurn (prepare, dream, pendingDream, drop)

  Bounds:
  - Linear branch 1..MaxTurns (MaxTurns = 3, PrewarmAt = 2, SwapAt = 3, MaxSceneRev = 2).
  - Single representative note key K; foreground actions: LandTurn, AmendScene, UserSetNote, DropSubtree.
  - Background writers: prepareNotebook (cancelled by LandTurn/Drop), prepareDream (single-flight,
    NOT cancelled by LandTurn, cancelled by Drop when base is dropped).
*)

CONSTANTS
  MaxTurns,
  PrewarmAt,
  SwapAt,
  MaxSceneRev,
  CheckSameSceneOnDream,  \* TRUE: dreamer.ts checks sameScene before commit; FALSE: pre-fix bug
  RetriggerPendingDream   \* TRUE: turn.ts queues pendingDream when dreaming; FALSE: pre-fix bug

VARIABLES
  head,                  \* 0..MaxTurns: current branch tip (active nodes are 1..head)
  sceneRev,              \* [1..MaxTurns -> 0..MaxSceneRev]: 0 if absent, >= 1 if live; bumped by AmendScene
  noteVal,               \* [1..MaxTurns -> {"none", "user", "dream"}]: note key K written at each node
  hasNotebook,           \* [1..MaxTurns -> BOOLEAN]: machine notebook committed on node
  dreamt,                \* [1..MaxTurns -> BOOLEAN]: dreamt flag on node
  tried,                 \* [1..MaxTurns -> BOOLEAN]: story.tried membership
  handoffAt,             \* 0..MaxTurns: latest node holding a committed prose handoff (0 = none)

  nbActive,              \* BOOLEAN: prepareNotebook fiber in flight
  nbNode,                \* 0..MaxTurns: target node of in-flight prepareNotebook
  nbSnapRev,             \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..nbNode

  dreamActive,           \* BOOLEAN: prepareDream fiber in flight
  dreamBase,             \* 0..MaxTurns: target node of in-flight prepareDream
  dreamPrewarm,          \* BOOLEAN: whether in-flight dream requests a prose handoff
  dreamSnapRev,          \* [1..MaxTurns -> 0..MaxSceneRev]: captured sceneRev along 1..dreamBase
  dreamUserTouched,      \* BOOLEAN: whether UserSetNote touched key K on 1..dreamBase while dreaming

  pendingDream,          \* 0..MaxTurns: queued node for single-flight dream re-trigger (0 = none)
  prewarmCrossed,        \* BOOLEAN: a turn landed at >= PrewarmAt without a handoff and is still live

  staleNotebookCommit,   \* BOOLEAN: error flag if prepareNotebook committed against a stale scene
  staleDreamCommit,      \* BOOLEAN: error flag if prepareDream committed against a stale scene
  lostUserNoteEdit,      \* BOOLEAN: error flag if prepareDream overwrote a concurrent user note edit
  orphanWrite            \* BOOLEAN: error flag if any background writer committed to a dropped node

vars == <<
  head, sceneRev, noteVal, hasNotebook, dreamt, tried, handoffAt,
  nbActive, nbNode, nbSnapRev,
  dreamActive, dreamBase, dreamPrewarm, dreamSnapRev, dreamUserTouched,
  pendingDream, prewarmCrossed,
  staleNotebookCommit, staleDreamCommit, lostUserNoteEdit, orphanWrite
>>

Nodes == 1..MaxTurns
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

Init ==
  /\ head = 0
  /\ sceneRev = ZeroRev
  /\ noteVal = ZeroNote
  /\ hasNotebook = ZeroBool
  /\ dreamt = ZeroBool
  /\ tried = ZeroBool
  /\ handoffAt = 0
  /\ nbActive = FALSE
  /\ nbNode = 0
  /\ nbSnapRev = ZeroRev
  /\ dreamActive = FALSE
  /\ dreamBase = 0
  /\ dreamPrewarm = FALSE
  /\ dreamSnapRev = ZeroRev
  /\ dreamUserTouched = FALSE
  /\ pendingDream = 0
  /\ prewarmCrossed = FALSE
  /\ staleNotebookCommit = FALSE
  /\ staleDreamCommit = FALSE
  /\ lostUserNoteEdit = FALSE
  /\ orphanWrite = FALSE

(*
  Foreground: LandTurn(triggerDream, startNb)
  Models turn.ts end(): lands a new node at head + 1, cancels any in-flight prepareNotebook,
  optionally starts prepareNotebook on the new node, and triggers prepareDream (forced when
  crossing PrewarmAt without a handoff; never cancels an in-flight dream).
*)
LandTurn(triggerDream, startNb) ==
  /\ head < MaxTurns
  /\ LET
       newHead == head + 1
       newRev == [sceneRev EXCEPT ![newHead] = 1]
       needPre == NeedsPrewarm(newHead, handoffAt)
       wantDream == triggerDream \/ needPre
       startDreamNow == wantDream /\ ~dreamActive
       queueDream == wantDream /\ dreamActive /\ RetriggerPendingDream
       snapNew == [i \in Nodes |-> IF i <= newHead THEN newRev[i] ELSE 0]
     IN
       /\ head' = newHead
       /\ sceneRev' = newRev
       /\ noteVal' = [noteVal EXCEPT ![newHead] = "none"]
       /\ hasNotebook' = [hasNotebook EXCEPT ![newHead] = FALSE]
       /\ dreamt' = [dreamt EXCEPT ![newHead] = FALSE]
       /\ tried' = IF startDreamNow THEN [tried EXCEPT ![newHead] = TRUE] ELSE [tried EXCEPT ![newHead] = FALSE]
       /\ nbActive' = startNb
       /\ nbNode' = IF startNb THEN newHead ELSE 0
       /\ nbSnapRev' = IF startNb THEN snapNew ELSE ZeroRev
       /\ dreamActive' = IF startDreamNow THEN TRUE ELSE dreamActive
       /\ dreamBase' = IF startDreamNow THEN newHead ELSE dreamBase
       /\ dreamPrewarm' = IF startDreamNow THEN needPre ELSE dreamPrewarm
       /\ dreamSnapRev' = IF startDreamNow THEN snapNew ELSE dreamSnapRev
       /\ dreamUserTouched' = IF startDreamNow THEN FALSE ELSE dreamUserTouched
       /\ pendingDream' = IF queueDream THEN newHead ELSE pendingDream
       /\ prewarmCrossed' = (prewarmCrossed \/ needPre)
       /\ UNCHANGED <<handoffAt, staleNotebookCommit, staleDreamCommit, lostUserNoteEdit, orphanWrite>>

(*
  Foreground: AmendScene(n)
  Models polish / record / setField amending an existing node n in 1..head:
  bumps sceneRev[n] (invalidating any in-flight notebook or dream whose path contains n).
  When a prewarmed branch is amended while a dream is in flight and RetriggerPendingDream is enabled,
  queues head for re-dreaming once the stale dream exits (as runStage("record") calls dream(prepareAt)).
*)
AmendScene(n) ==
  /\ n \in 1..head
  /\ sceneRev[n] < MaxSceneRev
  /\ sceneRev' = [sceneRev EXCEPT ![n] = @ + 1]
  /\ hasNotebook' = [i \in Nodes |-> IF i >= n THEN FALSE ELSE hasNotebook[i]]
  /\ pendingDream' =
       IF RetriggerPendingDream /\ prewarmCrossed /\ handoffAt = 0 /\ dreamActive /\ pendingDream = 0
       THEN head
       ELSE pendingDream
  /\ UNCHANGED <<
       head, noteVal, dreamt, tried, handoffAt,
       nbActive, nbNode, nbSnapRev,
       dreamActive, dreamBase, dreamPrewarm, dreamSnapRev, dreamUserTouched,
       prewarmCrossed,
       staleNotebookCommit, staleDreamCommit, lostUserNoteEdit, orphanWrite
     >>

(*
  Foreground: UserSetNote(n)
  Models session.setNote on node n in 1..head: writes key K without bumping sceneRev.
  Marks dreamUserTouched when n <= dreamBase so withoutTouched protects the user's edit.
*)
UserSetNote(n) ==
  /\ n \in 1..head
  /\ noteVal[n] /= "user"
  /\ noteVal' = [noteVal EXCEPT ![n] = "user"]
  /\ dreamUserTouched' = IF dreamActive /\ n <= dreamBase THEN TRUE ELSE dreamUserTouched
  /\ UNCHANGED <<
       head, sceneRev, hasNotebook, dreamt, tried, handoffAt,
       nbActive, nbNode, nbSnapRev,
       dreamActive, dreamBase, dreamPrewarm, dreamSnapRev,
       pendingDream, prewarmCrossed,
       staleNotebookCommit, staleDreamCommit, lostUserNoteEdit, orphanWrite
     >>

(*
  Foreground: DropSubtree(k)
  Models turn.ts drop(k): removes nodes k..head, cancels prepareNotebook,
  and cancels prepareDream iff dreamBase >= k (dropped).
*)
DropSubtree(k) ==
  /\ k \in 1..head
  /\ LET
       newHead == k - 1
       dropDream == dreamActive /\ dreamBase >= k
       newHandoff == IF handoffAt >= k THEN 0 ELSE handoffAt
       newPending == IF pendingDream >= k THEN 0 ELSE pendingDream
     IN
       /\ head' = newHead
       /\ sceneRev' = [i \in Nodes |-> IF i >= k THEN 0 ELSE sceneRev[i]]
       /\ noteVal' = [i \in Nodes |-> IF i >= k THEN "none" ELSE noteVal[i]]
       /\ hasNotebook' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE hasNotebook[i]]
       /\ dreamt' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE dreamt[i]]
       /\ tried' = [i \in Nodes |-> IF i >= k THEN FALSE ELSE tried[i]]
       /\ handoffAt' = newHandoff
       /\ nbActive' = FALSE
       /\ nbNode' = 0
       /\ nbSnapRev' = ZeroRev
       /\ dreamActive' = IF dropDream THEN FALSE ELSE dreamActive
       /\ dreamBase' = IF dropDream THEN 0 ELSE dreamBase
       /\ dreamPrewarm' = IF dropDream THEN FALSE ELSE dreamPrewarm
       /\ dreamSnapRev' = IF dropDream THEN ZeroRev ELSE dreamSnapRev
       /\ dreamUserTouched' = IF dropDream THEN FALSE ELSE dreamUserTouched
       /\ pendingDream' = newPending
       /\ prewarmCrossed' = FALSE
       /\ UNCHANGED <<staleNotebookCommit, staleDreamCommit, lostUserNoteEdit, orphanWrite>>

(*
  Background: NotebookCommit
  Models director.ts prepareNotebook commit: checks sameScene across 1..nbNode before writing.
*)
NotebookCommit ==
  /\ nbActive
  /\ LET
       live == nbNode >= 1 /\ nbNode <= head
       fresh == SameSceneUpTo(nbNode, nbSnapRev)
     IN
       /\ hasNotebook' = IF fresh THEN [hasNotebook EXCEPT ![nbNode] = TRUE] ELSE hasNotebook
       /\ orphanWrite' = (orphanWrite \/ (fresh /\ ~live))
       /\ staleNotebookCommit' = (staleNotebookCommit \/ (fresh /\ ~SameSceneUpTo(nbNode, nbSnapRev)))
       /\ nbActive' = FALSE
       /\ nbNode' = 0
       /\ nbSnapRev' = ZeroRev
       /\ UNCHANGED <<
            head, sceneRev, noteVal, dreamt, tried, handoffAt,
            dreamActive, dreamBase, dreamPrewarm, dreamSnapRev, dreamUserTouched,
            pendingDream, prewarmCrossed,
            staleDreamCommit, lostUserNoteEdit
          >>

(*
  Background: DreamCommit
  Models dreamer.ts prepareDream commit + turn.ts single-flight drain of pendingDream.
  - Checks node existence (log.nodes.has(base)).
  - When CheckSameSceneOnDream = TRUE, checks SameSceneUpTo(dreamBase, dreamSnapRev);
    on stale scene, aborts cleanly and deletes dreamBase from tried.
  - Respects withoutTouched (~dreamUserTouched) so a concurrent user note edit is never overwritten.
  - On exit, if RetriggerPendingDream and pendingDream is live, immediately starts the queued dream.
*)
DreamCommit ==
  /\ dreamActive
  /\ LET
       live == dreamBase >= 1 /\ dreamBase <= head
       fresh == SameSceneUpTo(dreamBase, dreamSnapRev)
       doCommit == live /\ (~CheckSameSceneOnDream \/ fresh)
       canWriteNote == doCommit /\ ~dreamUserTouched
       newNoteVal == IF canWriteNote THEN [noteVal EXCEPT ![dreamBase] = "dream"] ELSE noteVal
       newDreamt == IF doCommit THEN [dreamt EXCEPT ![dreamBase] = TRUE] ELSE dreamt
       newHandoff == IF doCommit /\ dreamPrewarm /\ dreamBase > handoffAt THEN dreamBase ELSE handoffAt
       newPrewarmCrossed == IF newHandoff > 0 THEN FALSE ELSE prewarmCrossed
       retrigger == RetriggerPendingDream /\ pendingDream >= 1 /\ pendingDream <= head
       nextBase == IF retrigger THEN pendingDream ELSE 0
       nextPrewarm == retrigger /\ NeedsPrewarm(nextBase, newHandoff)
       triedAfter == IF ~doCommit /\ live THEN [tried EXCEPT ![dreamBase] = FALSE] ELSE tried
       newTried == IF retrigger THEN [triedAfter EXCEPT ![nextBase] = TRUE] ELSE triedAfter
     IN
       /\ noteVal' = newNoteVal
       /\ dreamt' = newDreamt
       /\ handoffAt' = newHandoff
       /\ tried' = newTried
       /\ prewarmCrossed' = newPrewarmCrossed
       /\ orphanWrite' = (orphanWrite \/ (doCommit /\ ~live))
       /\ staleDreamCommit' = (staleDreamCommit \/ (doCommit /\ ~fresh))
       /\ lostUserNoteEdit' = (lostUserNoteEdit \/ (canWriteNote /\ dreamUserTouched))
       /\ dreamActive' = retrigger
       /\ dreamBase' = nextBase
       /\ dreamPrewarm' = nextPrewarm
       /\ dreamSnapRev' = IF retrigger THEN SnapRevTo(nextBase) ELSE ZeroRev
       /\ dreamUserTouched' = FALSE
       /\ pendingDream' = 0
       /\ UNCHANGED <<head, sceneRev, hasNotebook, nbActive, nbNode, nbSnapRev, staleNotebookCommit>>

Next ==
  \/ \E td \in BOOLEAN, sn \in BOOLEAN : LandTurn(td, sn)
  \/ \E n \in Nodes : AmendScene(n)
  \/ \E n \in Nodes : UserSetNote(n)
  \/ \E k \in Nodes : DropSubtree(k)
  \/ NotebookCommit
  \/ DreamCommit

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ head \in 0..MaxTurns
  /\ sceneRev \in [Nodes -> 0..MaxSceneRev]
  /\ noteVal \in [Nodes -> {"none", "user", "dream"}]
  /\ hasNotebook \in [Nodes -> BOOLEAN]
  /\ dreamt \in [Nodes -> BOOLEAN]
  /\ tried \in [Nodes -> BOOLEAN]
  /\ handoffAt \in 0..MaxTurns
  /\ nbActive \in BOOLEAN
  /\ nbNode \in 0..MaxTurns
  /\ nbSnapRev \in [Nodes -> 0..MaxSceneRev]
  /\ dreamActive \in BOOLEAN
  /\ dreamBase \in 0..MaxTurns
  /\ dreamPrewarm \in BOOLEAN
  /\ dreamSnapRev \in [Nodes -> 0..MaxSceneRev]
  /\ dreamUserTouched \in BOOLEAN
  /\ pendingDream \in 0..MaxTurns
  /\ prewarmCrossed \in BOOLEAN
  /\ staleNotebookCommit \in BOOLEAN
  /\ staleDreamCommit \in BOOLEAN
  /\ lostUserNoteEdit \in BOOLEAN
  /\ orphanWrite \in BOOLEAN

NoLostUserNoteEdit ==
  /\ ~lostUserNoteEdit
  /\ \A i \in 1..head : noteVal[i] = "user" => EffectiveNote(i) = "user"

NoStaleSceneNotebookCommit ==
  ~staleNotebookCommit

NoStaleSceneDreamCommit ==
  ~staleDreamCommit

NoOrphanWriteAfterDrop ==
  /\ ~orphanWrite
  /\ handoffAt <= head
  /\ \A i \in (head + 1)..MaxTurns :
       /\ sceneRev[i] = 0
       /\ noteVal[i] = "none"
       /\ ~hasNotebook[i]
       /\ ~dreamt[i]
       /\ ~tried[i]

NoPendingPrewarmLost ==
  prewarmCrossed => (handoffAt > 0 \/ dreamActive \/ pendingDream > 0)

====
