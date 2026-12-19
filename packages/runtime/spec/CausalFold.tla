---- MODULE CausalFold ----
EXTENDS Naturals, Sequences, FiniteSets

(*
  Model-checks the Cut 3 (#348) fold of one node's facts by source:

    prev --pre--> preState --record--> recState --amendments[1..k], in the order they happened--> state

  The rules: a field marked "x-authority": "logic" is written only by card.logic (pre and act); record and setField
  are rejected on it. A stored act (patch, events, seed) is a fact and is never replayed. A record rerun or skip
  replaces only that node's record segment; pre, amendments and every later node stay as they were. A node written
  before Cut 3 migrates exactly: opening -> pre, {patches, events} -> record, adjustPatch -> one "migrated"
  amendment (old act and setField patches, already apart from record's), actSeq -> the act counter.

  Run:
    nice -n 15 everystate -workers 2 packages/runtime/spec/CausalFold.tla
    nice -n 15 everystate -workers 2 -config packages/runtime/spec/CausalFoldBroken.cfg packages/runtime/spec/CausalFold.tla
    # or: vp run verify:spec

  Code mapping:
  - runtime/src/journal.ts             : Turn.pre (PreTurnFact), Turn.record (RecordFact), Turn.amendments
                                         (TurnAmendment: act | setField | migrated), Turn.actCount -> pre, rec, amends,
                                         nextSeq
  - runtime/src/turn-fold.ts           : foldTurn (pre, then record, then amendments in order) -> Fold; replayPatch
                                         (lenient: an op whose path is gone is skipped) -> Apply; actSeed(nodeId, n)
  - runtime/src/derived.ts             : settleFresh = foldTurn, cached per node and parent state
  - runtime/src/capabilities/world.ts  : computeLogicAct, worldAct (seed actSeed(node, actCount + 1)),
                                         validateSetFieldPatches -> Exec, SetField
  - runtime/src/state-authority.ts     : refuseLogicWrites (record's draft and setField alike: no owned value
                                         changes), authoredPatch (a setField kept as the change it makes, so no op
                                         stands on an owned field it left as it was) -> AuthorityGuard
  - runtime/src/pipeline/stages/narration.ts: the turn's pre.act rolled under actSeed(node, 1) -> the pre a turn lands
  - runtime/src/session.ts             : act (head only), setField (any node) append one amendment -> Act, SetField
  - runtime/src/pipeline/outcome.ts    : recordedTo / unrecordedTo replace or drop the node's record alone -> RunRecord
  - runtime/src/pipeline/run.ts        : settle(again) for runStage("record"); skipStage("record") -> RunRecord
  - server/src/sqlite-causal-nodes.ts  : the one migration (opening, patches/events, adjustPatch, actSeq) -> Init's migrated node

  The world, scaled down: gold and slain carry "x-authority": "logic"; potions is written by card.logic but the creator
  left it unmarked (the case a lint should flag); sword (an object: sword/sharp exists only with it) and sharp are
  descriptive. Prev holds gold = Price. Two logic acts: "buy" (needs gold >= Price, else throws; gold - Price,
  one potion more, event "bought") and "strike" (needs the sword, else throws; hits on roll 1 or a sharp sword:
  slain := TRUE, event "slain", else "missed"). The roll stands for the PRNG draw of the act's seed.

  Constants (TRUE is the design rule; the Broken cfg turns every rule off):
  - CausalOrder      : amendments fold in the order they happened (FALSE: two static slots, acts then setFields)
  - SplitSources     : record owns only its segment (FALSE: a rerun overwrites the act events, as before #348)
  - AuthorityGuard   : record and setField are rejected on a logic-authority field, on any node
  - SharedActCounter : pre.act and act amendments draw seeds from one per-node counter that also continues a
                       migrated node's actSeq (FALSE: amendments count only themselves, from 1)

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
  SharedActCounter

VARIABLES
  pre,        \* [act, roll, seed, patch, events]: the turn's pre-logic verdict (never written by a stage)
  rec,        \* [patch, events]: record's own segment (a migrated node's events also hold its old acts' events)
  amends,     \* Seq of [kind, act, roll, seed, patch, events]: acts, setFields (and a migrated one) in order
  nextSeq,    \* the node's act counter (Turn.actCount)
  live,       \* ghost: the state the player saw after the last write on the node
  log,        \* ghost: the amendments as they were committed
  pre0        \* ghost: pre as it was committed

vars == <<pre, rec, amends, nextSeq, live, log, pre0>>

Acts == {"buy", "strike"}
Rolls == 0..1
Owned == {"gold", "slain"}
Prev == [gold |-> Price, potions |-> 0, sword |-> TRUE, sharp |-> FALSE, slain |-> FALSE]
NoPre == [act |-> "none", roll |-> 0, seed |-> 0, patch |-> {}, events |-> {}]
NoRec == [patch |-> {}, events |-> {}]
\* A node written before Cut 3 with one act (actSeq 1: seed 1, a purchase) and record output: record kept its own
\* patches and the mixed events; the act's patch sat in adjustPatch and becomes one "migrated" amendment.
OldRec == [patch |-> {<<"sharp", TRUE>>}, events |-> {"bought", "told"}]
OldAdjust == [kind |-> "migrated", act |-> "none", roll |-> 0, seed |-> 0,
              patch |-> {<<"gold", 0>>, <<"potions", 1>>}, events |-> {}]
OldSeeds == {1}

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
NotAct(a) == a.kind /= "act"
IsMigrated(a) == a.kind = "migrated"
OwnedOps(p) == {op \in p : op[1] \in Owned}

RECURSIVE ApplyAll(_, _)
ApplyAll(s, seq) == IF seq = <<>> THEN s ELSE ApplyAll(Apply(s, Head(seq).patch), Tail(seq))

PreState == Apply(Prev, pre.patch)
RecState == Apply(PreState, rec.patch)
Ordered(seq) == IF CausalOrder THEN seq ELSE SelectSeq(seq, IsAct) \o SelectSeq(seq, NotAct)
FoldOf(r, seq) == ApplyAll(Apply(PreState, r.patch), Ordered(seq))
Fold == FoldOf(rec, amends)
\* The state amendment i folds over, in causal order.
StateBefore(i) == ApplyAll(RecState, SubSeq(amends, 1, i - 1))
\* Only what card.logic wrote, in order (a migrated amendment holds old act patches, so it counts as logic).
IsLogic(a) == a.kind \in {"act", "migrated"}
LogicFold == ApplyAll(Apply(Prev, pre.patch), SelectSeq(amends, IsLogic))
Migrated == \E i \in 1..Len(amends) : IsMigrated(amends[i])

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
  /\ \/ /\ rec = NoRec
        /\ amends = <<>>
        /\ \/ /\ pre = NoPre
              /\ nextSeq = 1
           \/ \E a \in Acts, roll \in Rolls :
                LET x == Exec(a, roll, Prev) IN
                /\ x.ok
                /\ pre = [act |-> a, roll |-> roll, seed |-> 1, patch |-> x.patch, events |-> x.events]
                /\ nextSeq = 2
     \/ /\ pre = NoPre \* the old opening was empty
        /\ rec = OldRec
        /\ amends = <<OldAdjust>>
        /\ nextSeq = 2 \* the migrated actSeq: the old act drew seed 1
  /\ live = FoldOf(rec, amends)
  /\ log = amends
  /\ pre0 = pre

(* runStage(node, "record") with the model's answer p, or skipStage(node, "record") as p = NoRec: only the node's
   record segment is replaced. *)
RunRecord(p) ==
  /\ \A op \in p.patch : OpValid(PreState, op)
  /\ Writable(p.patch)
  /\ LET wiped == [i \in 1..Len(amends) |-> IF IsAct(amends[i]) THEN [amends[i] EXCEPT !.events = {}] ELSE amends[i]]
         next == IF SplitSources THEN amends ELSE wiped
     IN
       /\ rec' = p
       /\ amends' = next
       /\ live' = FoldOf(p, next)
  /\ UNCHANGED <<pre, nextSeq, log, pre0>>

(* session.ts act: on the branch head, on the folded state, seed from the node's counter; appended as an act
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
  /\ UNCHANGED <<pre, rec, pre0>>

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
  /\ UNCHANGED <<pre, rec, nextSeq, pre0>>

Next ==
  \/ \E p \in RecordProposals \cup {NoRec} : RunRecord(p)
  \/ \E a \in Acts, roll \in Rolls : Act(a, roll)
  \/ \E op \in SetFieldOps : SetField(op)

Spec == Init /\ [][Next]_vars

State == [gold : 0..MaxGold, potions : 0..MaxPotions, sword : BOOLEAN, sharp : BOOLEAN, slain : BOOLEAN]

TypeOK ==
  /\ pre.act \in Acts \cup {"none"}
  /\ Len(amends) <= MaxAmend
  /\ \A i \in 1..Len(amends) : amends[i].kind \in {"act", "set", "migrated"}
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

\* Seeds of the node's acts (pre.act, act amendments, a migrated node's old acts) never repeat.
SeedsDistinct ==
  LET actIdx == {i \in 1..Len(amends) : IsAct(amends[i])}
      old == IF Migrated THEN OldSeeds ELSE {}
      preSeed == IF pre.act /= "none" THEN {pre.seed} ELSE {}
  IN /\ \A i, j \in actIdx : i /= j => amends[i].seed /= amends[j].seed
     /\ \A i \in actIdx : amends[i].seed \notin (old \cup preSeed)

====
