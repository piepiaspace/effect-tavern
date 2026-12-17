---- MODULE CausalFold ----
EXTENDS Naturals, Sequences, FiniteSets

(*
  Model-checks the Cut 3 (#348) fold of one node's facts by source, before its code exists:

    prev --pre--> preState --record--> recState --amendments[1..k], in the order they happened--> state

  The rules: a field marked "x-authority": "logic" is written only by card.logic (pre and act); record and setField
  are rejected on it. A stored act (patch, events, seed) is a fact and is never replayed. A record rerun or skip
  replaces only that node's record segment; pre, amendments and every later node stay as they were. A migrated
  legacyUnsplit node, whose one segment mixes old acts with record output, refuses record rerun/skip.

  Run:
    nice -n 15 everystate -workers 2 packages/runtime/spec/CausalFold.tla
    nice -n 15 everystate -workers 2 -config packages/runtime/spec/CausalFoldBroken.cfg packages/runtime/spec/CausalFold.tla
    # or: vp run verify:spec

  Code mapping (today's code, and the Cut 3 names from the brief):
  - runtime/src/journal.ts         : Turn.opening/patches/adjustPatch/actSeq/events -> pre, record, amendments[], legacyUnsplit
  - runtime/src/state-replay.ts    : replayPatch (lenient: an op whose path is gone is skipped) -> Apply
  - runtime/src/derived.ts         : settleFresh (the fold) -> Fold
  - runtime/src/state-check.ts     : computeLogicAct (seed from nodeId and actSeq), validateSetFieldPatches -> Exec, SetField
  - runtime/src/session.ts         : logicAct (head only), setField (any node) -> Act, SetField
  - runtime/src/pipeline/outcome.ts: recordedTo / unrecordedTo (today: overwrite turn.events) -> RunRecord
  - runtime/src/pipeline/run.ts    : settle(again) for runStage("record"); skipStage("record") -> RunRecord

  The world, scaled down: gold and slain carry "x-authority": "logic"; potions is written by card.logic but the creator
  left it unmarked (the case a lint should flag); sword (an object: sword/sharp exists only with it) and sharp are
  descriptive. Prev holds gold = Price. Two logic acts: "buy" (needs gold >= Price, else throws; gold - Price,
  one potion more, event "bought") and "strike" (needs the sword, else throws; hits on roll 1 or a sharp sword:
  slain := TRUE, event "slain", else "missed"). The roll stands for the PRNG draw of the act's seed.

  Constants (TRUE is the design rule; the Broken cfg turns every rule off):
  - CausalOrder      : amendments fold in the order they happened (FALSE: two static slots, acts then setFields)
  - SplitSources     : record owns only its segment (FALSE: today's recordedTo/unrecordedTo overwrite the act events)
  - AuthorityGuard   : record and setField are rejected on a logic-authority field, on any node
  - SharedActCounter : pre.act and act amendments draw seeds from one per-node counter that also continues a
                       migrated node's actSeq (FALSE: amendments count only themselves, from 1)
  - LegacyGuard      : a legacyUnsplit node refuses in-place record rerun/skip

  Bounds: MaxGold = 3, Price = 2, MaxPotions = 2, MaxAmend = 2. A node's descendants are not modelled: no rule reads
  or writes them (a rerun touches only its own node). Not modelled: theaters, polish, the storybook, nested paths
  under an owned field (record writing a parent of an owned field counts as writing it), one op per field per patch.
*)

CONSTANTS
  MaxGold,
  Price,
  MaxPotions,
  MaxAmend,
  CausalOrder,
  SplitSources,
  AuthorityGuard,
  SharedActCounter,
  LegacyGuard

VARIABLES
  pre,        \* [act, roll, seed, patch, events]: the turn's pre-logic verdict (never written by a stage)
  rec,        \* [patch, events]: record's own segment (or a legacy node's mixed one)
  amends,     \* Seq of [kind, act, roll, seed, patch, events]: acts and setFields in the order they happened
  legacy,     \* legacyUnsplit
  nextSeq,    \* the node's act counter (actSeq)
  live,       \* ghost: the state the player saw after the last write on the node
  log,        \* ghost: the amendments as they were committed
  pre0        \* ghost: pre as it was committed

vars == <<pre, rec, amends, legacy, nextSeq, live, log, pre0>>

Acts == {"buy", "strike"}
Rolls == 0..1
Owned == {"gold", "slain"}
Prev == [gold |-> Price, potions |-> 0, sword |-> TRUE, sharp |-> FALSE, slain |-> FALSE]
NoPre == [act |-> "none", roll |-> 0, seed |-> 0, patch |-> {}, events |-> {}]
NoRec == [patch |-> {}, events |-> {}]
\* A node written before Cut 3 that held both an act (seed 1, a purchase) and record output: one opaque segment.
LegacyRec == [patch |-> {<<"gold", 0>>, <<"potions", 1>>}, events |-> {"bought", "told"}]
LegacySeeds == {1}

\* JSON pointer existence: /sword/sharp exists only while the sword object does.
OpValid(s, op) == op[1] = "sharp" => s.sword

\* replayPatch: each op whose path exists lands; one whose parent is gone is skipped (and stays stored).
Apply(s, p) ==
  [f \in DOMAIN s |->
     IF \E op \in p : op[1] = f /\ OpValid(s, op)
     THEN (CHOOSE op \in p : op[1] = f)[2]
     ELSE s[f]]

\* computeLogicAct: card.logic.act on a state with a seed; a thrown rule is ok = FALSE.
Exec(a, roll, s) ==
  IF a = "buy"
  THEN IF s.gold >= Price
       THEN [ok |-> TRUE, events |-> {"bought"},
             patch |-> {<<"gold", s.gold - Price>>, <<"potions", IF s.potions < MaxPotions THEN s.potions + 1 ELSE MaxPotions>>}]
       ELSE [ok |-> FALSE, patch |-> {}, events |-> {}]
  ELSE IF ~s.sword THEN [ok |-> FALSE, patch |-> {}, events |-> {}]
       ELSE IF roll = 1 \/ s.sharp
            THEN [ok |-> TRUE, patch |-> {<<"slain", TRUE>>}, events |-> {"slain"}]
            ELSE [ok |-> TRUE, patch |-> {}, events |-> {"missed"}]

\* The fields an act's verdict reads.
Reads(a) == IF a = "buy" THEN {"gold"} ELSE {"sword", "sharp"}

IsAct(a) == a.kind = "act"
IsSet(a) == a.kind = "set"
OwnedOps(p) == {op \in p : op[1] \in Owned}

RECURSIVE ApplyAll(_, _)
ApplyAll(s, seq) == IF seq = <<>> THEN s ELSE ApplyAll(Apply(s, Head(seq).patch), Tail(seq))

PreState == Apply(Prev, pre.patch)
RecState == Apply(PreState, rec.patch)
Ordered(seq) == IF CausalOrder THEN seq ELSE SelectSeq(seq, IsAct) \o SelectSeq(seq, IsSet)
FoldOf(r, seq) == ApplyAll(Apply(PreState, r.patch), Ordered(seq))
Fold == FoldOf(rec, amends)
\* The state amendment i folds over, in causal order.
StateBefore(i) == ApplyAll(RecState, SubSeq(amends, 1, i - 1))
\* Only what card.logic wrote, in order (a legacy node's old purchase counts as logic).
LogicFold == ApplyAll(Apply(Prev, IF legacy THEN LegacyRec.patch ELSE pre.patch), SelectSeq(amends, IsAct))

\* The guard on record and setField writes.
Writable(p) == ~(AuthorityGuard /\ OwnedOps(p) /= {})

RecordProposals ==
  {[patch |-> {}, events |-> {"told"}]}
  \cup {[patch |-> {<<"gold", g>>}, events |-> {"told"}] : g \in {0, MaxGold}}
  \cup {[patch |-> {<<"potions", 0>>}, events |-> {"told"}]}
  \cup {[patch |-> {<<"sword", FALSE>>}, events |-> {"lost"}]}
  \cup {[patch |-> {<<"sharp", b>>}, events |-> {"told"}] : b \in BOOLEAN}
  \cup {[patch |-> {<<"slain", FALSE>>}, events |-> {"told"}]}

SetFieldOps == {<<"gold", MaxGold>>, <<"potions", 0>>, <<"sharp", TRUE>>}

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
  /\ live = FoldOf(rec, <<>>)
  /\ log = <<>>
  /\ pre0 = pre

(* runStage(node, "record") with the model's answer p, or skipStage(node, "record") as p = NoRec: only the node's
   record segment is replaced. *)
RunRecord(p) ==
  /\ ~(LegacyGuard /\ legacy)
  /\ \A op \in p.patch : OpValid(PreState, op)
  /\ Writable(p.patch)
  /\ LET wiped == [i \in 1..Len(amends) |-> IF IsAct(amends[i]) THEN [amends[i] EXCEPT !.events = {}] ELSE amends[i]]
         next == IF SplitSources THEN amends ELSE wiped
     IN
       /\ rec' = p
       /\ amends' = next
       /\ live' = FoldOf(p, next)
  /\ UNCHANGED <<pre, legacy, nextSeq, log, pre0>>

(* session.ts logicAct: on the branch head, on the folded state, seed from the node's counter; appended as an act
   amendment. *)
Act(a, roll) ==
  /\ Len(amends) < MaxAmend
  /\ LET x == Exec(a, roll, Fold)
         k == IF SharedActCounter THEN nextSeq ELSE 1 + Len(SelectSeq(amends, IsAct))
         e == [kind |-> "act", act |-> a, roll |-> roll, seed |-> k, patch |-> x.patch, events |-> x.events]
     IN
       /\ x.ok
       /\ amends' = Append(amends, e)
       /\ log' = Append(amends, e)
       /\ live' = Apply(Fold, x.patch)
  /\ nextSeq' = nextSeq + 1
  /\ UNCHANGED <<pre, rec, legacy, pre0>>

(* session.ts setField on any node: validated against the node's folded state and the authority guard; appended as a
   setField amendment. Nothing else moves. *)
SetField(op) ==
  /\ Len(amends) < MaxAmend
  /\ OpValid(Fold, op)
  /\ Writable({op})
  /\ LET e == [kind |-> "set", act |-> "none", roll |-> 0, seed |-> 0, patch |-> {op}, events |-> {}]
     IN /\ amends' = Append(amends, e)
        /\ log' = Append(amends, e)
  /\ live' = Apply(Fold, {op})
  /\ UNCHANGED <<pre, rec, legacy, nextSeq, pre0>>

Next ==
  \/ \E p \in RecordProposals \cup {NoRec} : RunRecord(p)
  \/ \E a \in Acts, roll \in Rolls : Act(a, roll)
  \/ \E op \in SetFieldOps : SetField(op)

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

(* The fold applies the node's facts in the order they happened: what the player saw is what the node folds to.
   Covers "set potions to 0, then buy": one potion, on the unmarked field both write. *)
FoldIsLive == Fold = live

\* Rerunning or skipping record leaves pre and every amendment, with its events, exactly as committed.
FactsKept == pre = pre0 /\ amends = log

\* An owned field holds exactly what card.logic wrote, whatever record or the player did around it.
OwnedByLogic == \A f \in Owned : Fold[f] = LogicFold[f]

(* A stored act that reads only owned fields still gives its stored verdict on the state it folds over: no purchase on
   money that is gone, no kill flipped. An act reading an unmarked or descriptive field is not covered (fold order
   decides; a lint flags a logic-written field without the mark). *)
OwnedVerdictsHold ==
  \A i \in 1..Len(amends) :
    (IsAct(amends[i]) /\ Reads(amends[i].act) \subseteq Owned) =>
      LET x == Exec(amends[i].act, amends[i].roll, StateBefore(i))
      IN x.ok /\ x.events = amends[i].events /\ OwnedOps(x.patch) = OwnedOps(amends[i].patch)

\* A legacyUnsplit node keeps its mixed segment as migrated; it folds and takes amendments.
LegacyKept == legacy => (rec = LegacyRec /\ pre = NoPre)

\* Seeds of the node's acts (pre.act, act amendments, a migrated node's old acts) never repeat.
SeedsDistinct ==
  LET actIdx == {i \in 1..Len(amends) : IsAct(amends[i])}
      old == IF legacy THEN LegacySeeds ELSE {}
      preSeed == IF pre.act /= "none" THEN {pre.seed} ELSE {}
  IN /\ \A i, j \in actIdx : i /= j => amends[i].seed /= amends[j].seed
     /\ \A i \in actIdx : amends[i].seed \notin (old \cup preSeed)

====
