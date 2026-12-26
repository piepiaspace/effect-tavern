---- MODULE EntryResidency ----
EXTENDS Naturals, Sequences

(*
  Model-checks cross-turn prompt entry residency, frozen DeliverySnapshots,
  standing head / tail placement, lookup, narrate, reword, and history folding.

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/EntryResidency.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/EntryResidencyBroken.cfg packages/runtime/spec/EntryResidency.tla
    # or: vp run verify:spec

  Code mapping (confirmed against commit 2b7cdec):
  - packages/runtime/src/context.ts : inStandingHead, residentOn, latest, contextLookup, freeze
  - packages/runtime/src/derived.ts : resident() recalled filter (L267-L275)
  - packages/runtime/src/layer.ts   : fixedPosition -> standing (head) / tail / entries
  - packages/runtime/src/session.ts : activeContext, lookup (L481, L849, L876), narrate (L1073)
  - packages/runtime/src/preview.ts : prepareNarrate useLive filter (L717-L741)

  Bounds:
  - Single entry E, MaxTurns = 3, MaxRev = 3 (~26,588 distinct states, depth 10).
  - Leaves out section (#sec) sub-entries and multi-source same-id shadowing.
*)

CONSTANTS
  MaxTurns,
  MaxRev,
  LatestBeforeFilter \* TRUE: current code (1aa2621); FALSE: pre-fix bug (filter before latest)

VARIABLES
  liveEnabled,   \* BOOLEAN (FALSE = disabled or pack unmounted)
  livePos,       \* "none" (on_demand), "head" (always@head), "tail" (always@tail)
  liveRes,       \* "permanent" | "window" | "turn"
  liveRev,       \* 1..MaxRev

  journal,       \* Seq(SnapOrNone)
  foldStart,     \* 1..(Len(journal)+1): turns < foldStart are folded out of window

  lastMode,            \* "none" | "act" | "reword"
  lastLookupStanding,  \* 0 (absent) or rev
  lastLookupRecalled,  \* 0 (absent) or rev
  lastNarrateStanding, \* 0 (absent) or rev
  lastNarrateTail,     \* 0 (absent) or rev
  lastNarrateRecalled, \* 0 (absent) or rev
  lastLiveEnabledAtTurn,
  lastLivePosAtTurn,
  lastLiveRevAtTurn,
  lastRewordBaseSnap

vars == <<
  liveEnabled, livePos, liveRes, liveRev,
  journal, foldStart,
  lastMode,
  lastLookupStanding, lastLookupRecalled,
  lastNarrateStanding, lastNarrateTail, lastNarrateRecalled,
  lastLiveEnabledAtTurn, lastLivePosAtTurn, lastLiveRevAtTurn, lastRewordBaseSnap
>>

NoSnap == [present |-> FALSE, rev |-> 0, res |-> "turn"]
Snap(r, res) == [present |-> TRUE, rev |-> r, res |-> res]

SnapSet ==
  {NoSnap} \cup [present : {TRUE}, rev : 1..MaxRev, res : {"permanent", "window", "turn"}]

Survives(snap, idx, start) ==
  snap.present /\ (snap.res = "permanent" \/ (snap.res = "window" /\ idx >= start))

RECURSIVE LatestDeliveryRec(_, _)
LatestDeliveryRec(path, idx) ==
  IF idx = 0 THEN [snap |-> NoSnap, idx |-> 0]
  ELSE IF path[idx].present THEN [snap |-> path[idx], idx |-> idx]
  ELSE LatestDeliveryRec(path, idx - 1)

\* Current code (context.ts:165-176): latest delivery first, then check residency survival.
ResidentOnFixed(path, start) ==
  LET last == LatestDeliveryRec(path, Len(path))
  IN IF last.snap.present /\ Survives(last.snap, last.idx, start)
     THEN last.snap
     ELSE NoSnap

\* Pre-fix mutation (filter before latest): resurrects superseded older deliveries.
RECURSIVE ResidentOnBrokenRec(_, _, _)
ResidentOnBrokenRec(path, idx, start) ==
  IF idx = 0 THEN NoSnap
  ELSE IF Survives(path[idx], idx, start) THEN path[idx]
  ELSE ResidentOnBrokenRec(path, idx - 1, start)

ResidentOn(path, start) ==
  IF LatestBeforeFilter
  THEN ResidentOnFixed(path, start)
  ELSE ResidentOnBrokenRec(path, Len(path), start)

\* derived.ts:267-275 resident(path, start): filters residentOn by live recalled (!r.position)
ResidentFiltered(path, start) ==
  IF liveEnabled /\ livePos = "none"
  THEN ResidentOn(path, start)
  ELSE NoSnap

EffPos == IF liveEnabled THEN livePos ELSE "none"

Latest2(resSnap, delSnap) ==
  IF delSnap.present THEN delSnap ELSE resSnap

Init ==
  /\ liveEnabled = TRUE
  /\ livePos = "none"
  /\ liveRes = "window"
  /\ liveRev = 1
  /\ journal = <<>>
  /\ foldStart = 1
  /\ lastMode = "none"
  /\ lastLookupStanding = 0
  /\ lastLookupRecalled = 0
  /\ lastNarrateStanding = 0
  /\ lastNarrateTail = 0
  /\ lastNarrateRecalled = 0
  /\ lastLiveEnabledAtTurn = TRUE
  /\ lastLivePosAtTurn = "none"
  /\ lastLiveRevAtTurn = 1
  /\ lastRewordBaseSnap = NoSnap

EditEntry(newEn, newPos, newRes) ==
  /\ liveRev < MaxRev
  /\ liveEnabled' = newEn
  /\ livePos' = newPos
  /\ liveRes' = newRes
  /\ liveRev' = liveRev + 1
  /\ UNCHANGED <<
       journal, foldStart,
       lastMode,
       lastLookupStanding, lastLookupRecalled,
       lastNarrateStanding, lastNarrateTail, lastNarrateRecalled,
       lastLiveEnabledAtTurn, lastLivePosAtTurn, lastLiveRevAtTurn, lastRewordBaseSnap
     >>

FoldHistory(newStart) ==
  /\ newStart > foldStart
  /\ newStart <= Len(journal) + 1
  /\ foldStart' = newStart
  /\ UNCHANGED <<
       liveEnabled, livePos, liveRes, liveRev, journal,
       lastMode,
       lastLookupStanding, lastLookupRecalled,
       lastNarrateStanding, lastNarrateTail, lastNarrateRecalled,
       lastLiveEnabledAtTurn, lastLivePosAtTurn, lastLiveRevAtTurn, lastRewordBaseSnap
     >>

RunAct(wantRead) ==
  /\ Len(journal) < MaxTurns
  /\ LET
       res == ResidentFiltered(journal, foldStart)
       heldRev == IF EffPos = "head" THEN liveRev ELSE IF res.present THEN res.rev ELSE 0
       canRead == liveEnabled /\ (livePos = "none") /\ (heldRev /= liveRev)
       delivered == IF wantRead /\ canRead THEN Snap(liveRev, liveRes) ELSE NoSnap
       lStanding == IF EffPos = "head" THEN liveRev ELSE 0
       lRecalled == IF res.present THEN res.rev ELSE 0
       told == Latest2(res, delivered)
       useLive == ~told.present
       nStanding == IF EffPos = "head" /\ useLive THEN liveRev ELSE 0
       nTail     == IF EffPos = "tail" /\ useLive THEN liveRev ELSE 0
       nRecalled == IF told.present THEN told.rev ELSE 0
     IN
       /\ journal' = Append(journal, delivered)
       /\ lastMode' = "act"
       /\ lastLookupStanding' = lStanding
       /\ lastLookupRecalled' = lRecalled
       /\ lastNarrateStanding' = nStanding
       /\ lastNarrateTail' = nTail
       /\ lastNarrateRecalled' = nRecalled
       /\ lastLiveEnabledAtTurn' = liveEnabled
       /\ lastLivePosAtTurn' = livePos
       /\ lastLiveRevAtTurn' = liveRev
       /\ lastRewordBaseSnap' = NoSnap
       /\ UNCHANGED <<liveEnabled, livePos, liveRes, liveRev, foldStart>>

RunReword ==
  /\ Len(journal) >= 1
  /\ LET
       k == Len(journal)
       prefix == SubSeq(journal, 1, k - 1)
       prefixFold == IF foldStart > k THEN k ELSE foldStart
       res == ResidentFiltered(prefix, prefixFold)
       baseSnap == journal[k]
       told == Latest2(res, baseSnap)
       useLive == ~told.present
       nStanding == IF EffPos = "head" /\ useLive THEN liveRev ELSE 0
       nTail     == IF EffPos = "tail" /\ useLive THEN liveRev ELSE 0
       nRecalled == IF told.present THEN told.rev ELSE 0
     IN
       /\ lastMode' = "reword"
       /\ lastLookupStanding' = 0
       /\ lastLookupRecalled' = 0
       /\ lastNarrateStanding' = nStanding
       /\ lastNarrateTail' = nTail
       /\ lastNarrateRecalled' = nRecalled
       /\ lastLiveEnabledAtTurn' = liveEnabled
       /\ lastLivePosAtTurn' = livePos
       /\ lastLiveRevAtTurn' = liveRev
       /\ lastRewordBaseSnap' = baseSnap
       /\ UNCHANGED <<liveEnabled, livePos, liveRes, liveRev, journal, foldStart>>

Next ==
  \/ \E en \in BOOLEAN, p \in {"none", "head", "tail"}, r \in {"permanent", "window", "turn"} : EditEntry(en, p, r)
  \/ \E s \in 1..(MaxTurns + 1) : FoldHistory(s)
  \/ \E w \in BOOLEAN : RunAct(w)
  \/ RunReword

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ liveEnabled \in BOOLEAN
  /\ livePos \in {"none", "head", "tail"}
  /\ liveRes \in {"permanent", "window", "turn"}
  /\ liveRev \in 1..MaxRev
  /\ Len(journal) <= MaxTurns
  /\ \A i \in 1..Len(journal) : journal[i] \in SnapSet
  /\ foldStart \in 1..(MaxTurns + 1)
  /\ lastMode \in {"none", "act", "reword"}

NoDoubleInNarrate ==
  /\ ~(lastNarrateStanding > 0 /\ lastNarrateRecalled > 0)
  /\ ~(lastNarrateTail > 0 /\ lastNarrateRecalled > 0)

NoDoubleInLookup ==
  ~(lastLookupStanding > 0 /\ lastLookupRecalled > 0)

LiveFixedEntryTakesEffect ==
  /\ ((lastMode = "act" /\ lastLiveEnabledAtTurn /\ lastLivePosAtTurn = "head") => (lastNarrateStanding = lastLiveRevAtTurn))
  /\ ((lastMode = "act" /\ lastLiveEnabledAtTurn /\ lastLivePosAtTurn = "tail") => (lastNarrateTail = lastLiveRevAtTurn))

RewordPreservesFrozen ==
  (lastMode = "reword" /\ lastRewordBaseSnap.present) =>
    (lastNarrateRecalled = lastRewordBaseSnap.rev /\ lastNarrateStanding = 0 /\ lastNarrateTail = 0)

NoGhostWhenDisabled ==
  (lastMode = "act" /\ ~lastLiveEnabledAtTurn) =>
    (lastNarrateStanding = 0 /\ lastNarrateTail = 0 /\ lastNarrateRecalled = 0)

LatestDeliveredRev ==
  LET last == LatestDeliveryRec(journal, Len(journal))
  IN IF last.snap.present THEN last.snap.rev ELSE 0

NoSupersededDeliveryResurrection ==
  (lastMode = "act" /\ lastNarrateRecalled > 0) =>
    (lastNarrateRecalled >= LatestDeliveredRev)

====
