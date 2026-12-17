---- MODULE CausalFold ----
EXTENDS Naturals, Sequences, FiniteSets

(*
  Model-checks the Cut 3 (#348) fold of one node's facts by source, before its code exists:

    prev --pre--> preState --record--> recState --amendments[1..k], in seq order--> state

  and what a record rerun or skip may do to the facts around it. One node P under a fixed parent state;
  an optional child C whose own pre.act was rolled on P's state.

  Run:
    everystate -workers auto packages/runtime/spec/CausalFold.tla
    everystate -workers auto -config packages/runtime/spec/CausalFoldBroken.cfg packages/runtime/spec/CausalFold.tla
    # or: vp run verify:spec

  Code mapping (today's code, b886d2fe, and the Cut 3 names from the brief):
  - runtime/src/journal.ts         : Turn.opening/patches/adjustPatch/actSeq/events -> pre, record, amendments[], legacyUnsplit
  - runtime/src/state-replay.ts    : replayPatch (lenient: an op whose path is gone is dropped) -> Apply
  - runtime/src/derived.ts         : settleFresh (the fold) -> Fold
  - runtime/src/state-check.ts     : computeLogicAct (seed from nodeId and actSeq), validateSetFieldPatches -> Exec, SetField
  - runtime/src/session.ts         : logicAct (head only), setField (any node) -> Act, SetField
  - runtime/src/pipeline/outcome.ts: recordedTo / unrecordedTo (today: overwrite turn.events) -> RunRecord
  - runtime/src/pipeline/run.ts    : settle(again) for runStage("record"); scene.ts declined for skipStage("record")
  - runtime/src/pipeline/run.ts    : sibling/compose (child under P) -> AddChild

  The world, scaled down: gold (soft), potions (soft), sword (soft, an object: sword/sharp exists only with it),
  sharp (soft), slain ("x-authority": "logic"). Prev holds gold = Price: one purchase's worth.
  Two logic acts: "buy" (needs gold >= Price, a free potion slot; else throws "not enough gold") and "strike"
  (needs the sword, else throws; hits on roll 1 or a sharp sword: slain := TRUE, event "slain", else "missed").
  The roll stands for the PRNG draw of the act's seed: drawn once, stored, reused on every replay.
  The brief's "set gold to 100, then buy for 5: 95 and one potion" is here "setField gold := MaxGold, then buy".

  Constants (TRUE / the named value is the design rule; the Broken cfg turns every rule off):
  - CausalOrder      : amendments fold in seq order (FALSE: the two static slots the brief rejects, acts then setFields)
  - SplitSources     : record owns only its segment (FALSE: today's recordedTo/unrecordedTo overwrite the act events)
  - ReplayRule       : "sameVerdict" (a rerun re-executes each act with its stored type, payload and seed on the new
                       recState and is refused if one throws or yields other events), "valid" (the brief's literal rule:
                       refused only if one throws), "none" (record replaced, stored act patches kept as they were)
  - StrictSetField   : a setField amendment must still apply whole on the replayed state, else the rerun is refused
                       (FALSE: replayPatch's leniency silently drops its ops whose path is gone)
  - AuthorityGuard   : record's write validator refuses x-authority logic (and x-hidden) fields
  - GuardDescendants : a record rerun/skip on a node is refused while a descendant holds an act rolled on its state
  - SharedActCounter : pre.act and act amendments draw seeds from one per-node counter that also continues a
                       migrated node's actSeq (FALSE: amendments count only themselves, from 1)
  - LegacyGuard      : a legacyUnsplit node refuses in-place record rerun/skip

  Bounds: MaxGold = 3, Price = 2, MaxPotions = 2, MaxAmend = 2; one child. Not modelled: theaters, polish, the
  storybook, several children or grandchildren (a child stands for any descendant), patches beyond one op per field.
  A player's setField on an ancestor is the player's own override and is never refused for its descendants: it may
  leave a descendant's act stale by the player's choice, so ChildVerdictsHold covers record reruns and skips only
  (a record answer is the model's, not the player's).
*)

CONSTANTS
  MaxGold,
  Price,
  MaxPotions,
  MaxAmend,
  CausalOrder,
  SplitSources,
  ReplayRule,
  StrictSetField,
  AuthorityGuard,
  GuardDescendants,
  SharedActCounter,
  LegacyGuard

VARIABLES
  pre,        \* [act, roll, seed, patch, events]: the turn's opening / pre-logic verdict (never written by a stage)
  rec,        \* [patch, events]: record's own segment (or a legacy node's mixed one)
  amends,     \* Seq of [kind, act, roll, seed, patch, events, ev0]: acts and setFields in the order they happened
  legacy,     \* legacyUnsplit
  nextSeq,    \* the node's act counter (actSeq)
  child,      \* [exists, act, roll, events]: a child whose pre.act was rolled on P's folded state
  live,       \* ghost: the state the player saw after the last write that committed on P
  actsMade,   \* ghost: acts ever committed as amendments of P
  pre0,       \* ghost: pre as it was committed
  dropped,    \* ghost: a committed rerun left a setField op out
  staleChild  \* ghost: a committed rerun/skip left the child's act disagreeing with its own input state

vars == <<pre, rec, amends, legacy, nextSeq, child, live, actsMade, pre0, dropped, staleChild>>

Acts == {"buy", "strike"}
Rolls == 0..1
Prev == [gold |-> Price, potions |-> 0, sword |-> TRUE, sharp |-> FALSE, slain |-> FALSE]
NoPre == [act |-> "none", roll |-> 0, seed |-> 0, patch |-> {}, events |-> {}]
NoRec == [patch |-> {}, events |-> {}]
\* A node written before Cut 3 that held both an act (seed 1) and record output: one opaque segment after migration.
LegacyRec == [patch |-> {<<"gold", 1>>, <<"potions", 1>>}, events |-> {"bought", "told"}]
LegacySeeds == {1}
NoChild == [exists |-> FALSE, act |-> "none", roll |-> 0, events |-> {}]

\* JSON pointer existence: /sword/sharp exists only while the sword object does.
OpValid(s, op) == op[1] = "sharp" => s.sword

\* replayPatch: each op whose path exists lands; one whose parent is gone is dropped.
Apply(s, p) ==
  [f \in DOMAIN s |->
     IF \E op \in p : op[1] = f /\ OpValid(s, op)
     THEN (CHOOSE op \in p : op[1] = f)[2]
     ELSE s[f]]

Fail == [ok |-> FALSE, patch |-> {}, events |-> {}]

\* computeLogicAct: card.logic.act on a state with a seed; a thrown rule is ok = FALSE.
Exec(a, roll, s) ==
  IF a = "buy"
  THEN IF s.gold >= Price /\ s.potions < MaxPotions
       THEN [ok |-> TRUE, patch |-> {<<"gold", s.gold - Price>>, <<"potions", s.potions + 1>>}, events |-> {"bought"}]
       ELSE Fail
  ELSE IF ~s.sword THEN Fail
       ELSE IF roll = 1 \/ s.sharp
            THEN [ok |-> TRUE, patch |-> {<<"slain", TRUE>>}, events |-> {"slain"}]
            ELSE [ok |-> TRUE, patch |-> {}, events |-> {"missed"}]

IsAct(a) == a.kind = "act"
IsSet(a) == a.kind = "set"

RECURSIVE ApplyAll(_, _)
ApplyAll(s, seq) == IF seq = <<>> THEN s ELSE ApplyAll(Apply(s, Head(seq).patch), Tail(seq))

PreState == Apply(Prev, pre.patch)
RecState == Apply(PreState, rec.patch)
Ordered(seq) == IF CausalOrder THEN seq ELSE SelectSeq(seq, IsAct) \o SelectSeq(seq, IsSet)
FoldOf(r, seq) == ApplyAll(Apply(PreState, r.patch), Ordered(seq))
Fold == FoldOf(rec, amends)
\* The state amendment i was committed on, in causal order.
StateBefore(i) == ApplyAll(RecState, SubSeq(amends, 1, i - 1))

(* A rerun's replay of the node's amendments on a new recState: acts re-execute with their stored roll (seed);
   setFields keep their ops, which the fold drops where the path is gone. *)
RECURSIVE Replay(_, _)
Replay(s, seq) ==
  IF seq = <<>> THEN [ok |-> TRUE, out |-> <<>>, dropped |-> FALSE]
  ELSE
    LET a == Head(seq) IN
    IF IsAct(a)
    THEN
      LET x == Exec(a.act, a.roll, s) IN
      IF ~x.ok \/ (ReplayRule = "sameVerdict" /\ x.events /= a.events)
      THEN [ok |-> FALSE, out |-> <<>>, dropped |-> FALSE]
      ELSE
        LET rest == Replay(Apply(s, x.patch), Tail(seq))
        IN [ok |-> rest.ok, out |-> <<[a EXCEPT !.patch = x.patch, !.events = x.events]>> \o rest.out,
            dropped |-> rest.dropped]
    ELSE
      LET gone == \E op \in a.patch : ~OpValid(s, op)
          rest == Replay(Apply(s, a.patch), Tail(seq))
      IN [ok |-> rest.ok, out |-> <<a>> \o rest.out, dropped |-> gone \/ rest.dropped]

ChildHasAct == child.exists /\ child.act /= "none"
ChildHolds(s) ==
  ~ChildHasAct \/ (LET x == Exec(child.act, child.roll, s) IN x.ok /\ x.events = child.events)

RecordProposals ==
  {[patch |-> {}, events |-> {"told"}]}
  \cup {[patch |-> {<<"gold", g>>}, events |-> {"told"}] : g \in 0..MaxGold}
  \cup {[patch |-> {<<"sword", FALSE>>}, events |-> {"lost"}]}
  \cup {[patch |-> {<<"sharp", b>>}, events |-> {"told"}] : b \in BOOLEAN}
  \cup {[patch |-> {<<"slain", FALSE>>}, events |-> {"told"}]}

SetFieldOps == {<<"gold", MaxGold>>, <<"sharp", TRUE>>}

Init ==
  /\ \/ /\ legacy = FALSE
        /\ rec = NoRec
        /\ \/ /\ pre = NoPre
              /\ nextSeq = 1
           \/ \E a \in Acts, roll \in Rolls :
                LET x == Exec(a, roll, Prev) IN
                /\ x.ok
                /\ pre = [act |-> a, roll |-> roll, seed |-> 1, patch |-> x.patch, events |-> x.events]
                /\ nextSeq = 2
     \/ /\ legacy = TRUE
        /\ pre = NoPre
        /\ rec = LegacyRec
        /\ nextSeq = 2 \* the migrated actSeq: the old act drew seed 1
  /\ amends = <<>>
  /\ child = NoChild
  /\ live = FoldOf(rec, <<>>)
  /\ actsMade = 0
  /\ pre0 = pre
  /\ dropped = FALSE
  /\ staleChild = FALSE

(* runStage(node, "record") with the model's answer p, or skipStage(node, "record") as p = NoRec
   (pipeline/run.ts settle(again); scene.ts declined -> outcome.ts recordedTo / unrecordedTo). *)
RunRecord(p) ==
  /\ ~(LegacyGuard /\ legacy)
  /\ ~(GuardDescendants /\ ChildHasAct)
  /\ \A op \in p.patch : OpValid(PreState, op)
  /\ ~(AuthorityGuard /\ \E op \in p.patch : op[1] = "slain")
  /\ LET r == Replay(Apply(PreState, p.patch), amends)
         accepted == ReplayRule = "none" \/ (r.ok /\ (StrictSetField => ~r.dropped))
         kept == IF ReplayRule = "none" THEN amends ELSE r.out
         wiped == [i \in 1..Len(kept) |-> IF IsAct(kept[i]) THEN [kept[i] EXCEPT !.events = {}] ELSE kept[i]]
         next == IF SplitSources THEN kept ELSE wiped
     IN
       /\ accepted
       /\ rec' = p
       /\ amends' = next
       /\ live' = FoldOf(p, next)
       /\ dropped' = (dropped \/ (ReplayRule /= "none" /\ r.dropped))
       /\ staleChild' = (staleChild \/ ~ChildHolds(FoldOf(p, next)))
  /\ UNCHANGED <<pre, legacy, nextSeq, child, actsMade, pre0>>

(* session.ts logicAct: on the branch head only (a leaf: no child yet), on the folded state, seed from the node's
   counter; appended as an act amendment. *)
Act(a, roll) ==
  /\ ~child.exists
  /\ Len(amends) < MaxAmend
  /\ LET x == Exec(a, roll, Fold)
         k == IF SharedActCounter THEN nextSeq ELSE 1 + Len(SelectSeq(amends, IsAct))
     IN
       /\ x.ok
       /\ amends' = Append(amends, [kind |-> "act", act |-> a, roll |-> roll, seed |-> k,
                                    patch |-> x.patch, events |-> x.events, ev0 |-> x.events])
       /\ live' = Apply(Fold, x.patch)
  /\ nextSeq' = nextSeq + 1
  /\ actsMade' = actsMade + 1
  /\ UNCHANGED <<pre, rec, legacy, child, pre0, dropped, staleChild>>

(* session.ts setField: validated against the node's folded state (validateSetFieldPatches), on any node, never
   refused for descendants; appended as a setField amendment. *)
SetField(op) ==
  /\ Len(amends) < MaxAmend
  /\ OpValid(Fold, op)
  /\ amends' = Append(amends, [kind |-> "set", act |-> "none", roll |-> 0, seed |-> 0,
                               patch |-> {op}, events |-> {}, ev0 |-> {}])
  /\ live' = Apply(Fold, {op})
  /\ UNCHANGED <<pre, rec, legacy, nextSeq, child, actsMade, pre0, dropped, staleChild>>

\* A child turn under P (also under a legacy node), its pre.act rolled on P's folded state.
AddChild(a, roll) ==
  /\ ~child.exists
  /\ \/ /\ a = "none"
        /\ roll = 0
        /\ child' = [exists |-> TRUE, act |-> "none", roll |-> 0, events |-> {}]
     \/ /\ a \in Acts
        /\ LET x == Exec(a, roll, Fold) IN
             /\ x.ok
             /\ child' = [exists |-> TRUE, act |-> a, roll |-> roll, events |-> x.events]
  /\ UNCHANGED <<pre, rec, amends, legacy, nextSeq, live, actsMade, pre0, dropped, staleChild>>

Next ==
  \/ \E p \in RecordProposals \cup {NoRec} : RunRecord(p)
  \/ \E a \in Acts, roll \in Rolls : Act(a, roll)
  \/ \E op \in SetFieldOps : SetField(op)
  \/ \E a \in Acts \cup {"none"}, roll \in Rolls : AddChild(a, roll)

Spec == Init /\ [][Next]_vars

State == [gold : 0..MaxGold, potions : 0..MaxPotions, sword : BOOLEAN, sharp : BOOLEAN, slain : BOOLEAN]

TypeOK ==
  /\ legacy \in BOOLEAN
  /\ pre.act \in Acts \cup {"none"}
  /\ Len(amends) <= MaxAmend
  /\ \A i \in 1..Len(amends) : amends[i].kind \in {"act", "set"}
  /\ nextSeq \in 1..(MaxAmend + 2)
  /\ live \in State
  /\ Fold \in State
  /\ actsMade \in 0..MaxAmend
  /\ dropped \in BOOLEAN
  /\ staleChild \in BOOLEAN

(* The fold replays the node's facts in the order they happened: what the player saw is what the node folds to.
   Covers "set gold, then buy": MaxGold - Price gold and one potion more. *)
FoldIsLive == Fold = live

\* Rerunning or skipping record never removes pre or an amendment, nor an act's events.
EventsKept ==
  /\ pre = pre0
  /\ Len(SelectSeq(amends, IsAct)) = actsMade
  /\ \A i \in 1..Len(amends) : IsAct(amends[i]) => amends[i].events /= {}

\* Every stored act is what its type, payload and seed give on the state it now folds over.
ActsConsistent ==
  \A i \in 1..Len(amends) :
    IsAct(amends[i]) =>
      LET x == Exec(amends[i].act, amends[i].roll, StateBefore(i))
      IN x.ok /\ x.patch = amends[i].patch /\ (SplitSources => x.events = amends[i].events)

\* A committed verdict (an act's events) is never changed in place: only a swipe rerolls.
VerdictsStable == \A i \in 1..Len(amends) : IsAct(amends[i]) => amends[i].events \in {amends[i].ev0, {}}

\* No committed rerun leaves out an op of a player's setField.
SetFieldsExact == ~dropped

\* Record never writes a logic-authority field.
RecordRespectsAuthority == \A op \in rec.patch : op[1] /= "slain"

\* A legacyUnsplit node keeps its mixed segment as migrated; it folds and takes amendments and children.
LegacyKept == legacy => (rec = LegacyRec /\ pre = NoPre)

\* A record rerun/skip never leaves a descendant's act standing on a state that no longer gives it.
ChildVerdictsHold == ~staleChild

\* Seeds of the node's acts (pre.act, act amendments, and a migrated node's old acts) never repeat.
SeedsDistinct ==
  LET actIdx == {i \in 1..Len(amends) : IsAct(amends[i])}
      old == IF legacy THEN LegacySeeds ELSE {}
      preSeed == IF pre.act /= "none" THEN {pre.seed} ELSE {}
  IN /\ \A i, j \in actIdx : i /= j => amends[i].seed /= amends[j].seed
     /\ \A i \in actIdx : amends[i].seed \notin (old \cup preSeed)

====
