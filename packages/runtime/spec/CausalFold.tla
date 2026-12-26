---- MODULE CausalFold ----
EXTENDS Naturals, Sequences, FiniteSets

(*
  Model-checks the Cut 3 (#348) fold of one node's facts by source:

    prev --pre--> preState --record--> recState --amendments[1..k], in the order they happened--> state

  The rules: a field marked "x-authority": "logic" is written only by card.logic (pre and act); record and setField
  are rejected on it. Every folded state fits the state's shape, as each write's did when it was checked: a source whose
  patch, replayed whole over a parent that has changed since (an ancestor's rerun switched the union branch it adds
  into), would leave a fitting state unfit lands nothing, stays stored, and lands again once it fits. A stored act (patch, events, seed) is a fact and is never replayed. A record rerun or skip
  replaces only that node's record segment; pre, amendments and every later node stay as they were. A node written
  before Cut 3 migrates exactly: opening -> pre, {patches, events} -> record, adjustPatch -> one "migrated"
  amendment (old act and setField patches, already apart from record's), actSeq -> the act counter.

  Run:
    timeout 60 nice -n 15 everystate -workers 2 packages/runtime/spec/CausalFold.tla
    timeout 60 nice -n 15 everystate -workers 2 -config packages/runtime/spec/CausalFoldBroken.cfg packages/runtime/spec/CausalFold.tla
    # or: vp run verify:spec

  Code mapping:
  - runtime/src/journal.ts             : Turn.pre (PreTurnFact), Turn.record (RecordFact), Turn.amendments
                                         (TurnAmendment: act | setField | migrated), Turn.actCount -> pre, rec, amends,
                                         nextSeq
  - runtime/src/turn-fold.ts           : foldTurn (pre, then record, then amendments in order, each source whole) -> Fold;
                                         replayPatch (lenient: an op whose path is gone is skipped) -> Apply;
                                         actSeed(nodeId, n)
  - runtime/src/derived.ts             : foldIn (foldTurn under compiled.validate: a source that leaves a fitting state
                                         unfit is dropped, its reason kept) -> Step, ShapeGuard; settleFresh = foldIn,
                                         cached per node and parent state; a parent's state changing -> Ancestor
  - runtime/src/capabilities/world.ts  : computeLogicAct, worldAct (seed actSeed(node, actCount + 1)),
                                         validateSetFieldPatches -> Exec, SetField
  - runtime/src/state-authority.ts     : landOp in write mode (record's draft and setField alike: no owned value
                                         moves) -> AuthorityGuard; landOp in fold mode, foldOthers (record's patch and a
                                         setField landed completed, OwnedLeaf.tla models it) -> Apply on them
  - runtime/src/pipeline/stages/narration.ts: the turn's pre.act rolled under actSeed(node, 1) -> the pre a turn lands
  - runtime/src/perform.ts             : act (head only, session-act.ts), setField (any node) append one amendment
                                         -> Act, SetField
  - runtime/src/projection.ts          : SourceView.dropped, the reason the Inspector shows for a dropped source
  - runtime/src/pipeline/outcome.ts    : recordedTo / unrecordedTo replace or drop the node's record alone -> RunRecord
  - runtime/src/pipeline/run.ts        : settle(again) for runStage("record"); skipStage("record") -> RunRecord
  - server/src/sqlite-causal-nodes.ts  : the one migration (opening, patches/events, adjustPatch, actSeq) -> Init's migrated node

  The world, scaled down: gold and slain carry "x-authority": "logic"; potions is written by card.logic but the creator
  left it unmarked (the case a lint should flag); sword and sharp are descriptive: sword is a union, "sword" or "bow"
  (two branches of one object, so a path into it resolves on either) or "none" (no object: a path into it is gone),
  and the shape admits sharp only on the sword branch. Prev holds gold = Price. Two logic acts: "buy" (needs gold >= Price, else throws; gold - Price,
  one potion more, event "bought") and "strike" (needs the sword, else throws; hits on roll 1 or a sharp sword:
  slain := TRUE, event "slain", else "missed"). The roll stands for the PRNG draw of the act's seed.

  Constants (TRUE is the design rule; the Broken cfg turns every rule off):
  - CausalOrder      : amendments fold in the order they happened (FALSE: two static slots, acts then setFields)
  - SplitSources     : record owns only its segment (FALSE: a rerun overwrites the act events, as before #348)
  - AuthorityGuard   : record and setField are rejected on a logic-authority field, on any node
  - SharedActCounter : pre.act and act amendments draw seeds from one per-node counter that also continues a
                       migrated node's actSeq (FALSE: amendments count only themselves, from 1)
  - ShapeGuard       : a source that would leave a fitting state unfit is dropped (FALSE: it lands, as before)

  Bounds: MaxGold = 3, Price = 2, MaxPotions = 2, MaxAmend = 2. A node's descendants are not modelled: no rule reads
  or writes them (a rerun touches only its own node). Its ancestors are one variable, the parent's state, which their
  own reruns and edits move (Ancestor). Not modelled: theaters, polish, the storybook, nested paths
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
  ShapeGuard

VARIABLES
  prev,       \* the parent's state: what the node folds over, moved by its ancestors' own writes
  pre,        \* [act, roll, seed, patch, events]: the turn's pre-logic verdict (never written by a stage)
  rec,        \* [patch, events]: record's own segment (a migrated node's events also hold its old acts' events)
  amends,     \* Seq of [kind, act, roll, seed, patch, events]: acts, setFields (and a migrated one) in order
  nextSeq,    \* the node's act counter (Turn.actCount)
  live,       \* ghost: the state the player saw after the last write on the node
  log,        \* ghost: the amendments as they were committed
  pre0        \* ghost: pre as it was committed

vars == <<prev, pre, rec, amends, nextSeq, live, log, pre0>>

Acts == {"buy", "strike"}
Rolls == 0..1
Owned == {"gold", "slain"}
Prev == [gold |-> Price, potions |-> 0, sword |-> "sword", sharp |-> FALSE, slain |-> FALSE]
Gear == {"sword", "bow", "none"}
NoPre == [act |-> "none", roll |-> 0, seed |-> 0, patch |-> {}, events |-> {}]
NoRec == [patch |-> {}, events |-> {}]
\* A node written before Cut 3 with one act (actSeq 1: seed 1, a purchase) and record output: record kept its own
\* patches and the mixed events; the act's patch sat in adjustPatch and becomes one "migrated" amendment.
OldRec == [patch |-> {<<"sharp", TRUE>>}, events |-> {"bought", "told"}]
OldAdjust == [kind |-> "migrated", act |-> "none", roll |-> 0, seed |-> 0,
              patch |-> {<<"gold", 0>>, <<"potions", 1>>}, events |-> {}]
OldSeeds == {1}

\* JSON pointer existence: /sword/sharp resolves while the object does, on either branch.
OpValid(s, op) == op[1] = "sharp" => s.sword /= "none"

\* The state's shape (compiled.validate): sharp only on the sword branch.
Fits(s) == s.sharp => s.sword = "sword"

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
  ELSE IF s.sword /= "sword" THEN [ok |-> FALSE, patch |-> {}, events |-> {}]
       ELSE IF roll = 1 \/ s.sharp
            THEN [ok |-> TRUE, patch |-> {<<"slain", TRUE>>}, events |-> {"slain"}]
            ELSE [ok |-> TRUE, patch |-> {}, events |-> {"missed"}]

\* The fields an act's verdict reads.
Reads(a) == IF a = "buy" THEN {"gold"} ELSE {"sword", "sharp"}

IsAct(a) == a.kind = "act"
NotAct(a) == a.kind /= "act"
IsMigrated(a) == a.kind = "migrated"
OwnedOps(p) == {op \in p : op[1] \in Owned}

\* foldIn: one source's patch replayed whole; one that would leave a fitting state unfit lands nothing.
Step(s, p) == IF ShapeGuard /\ Fits(s) /\ ~Fits(Apply(s, p)) THEN s ELSE Apply(s, p)

RECURSIVE ApplyAll(_, _)
ApplyAll(s, seq) == IF seq = <<>> THEN s ELSE ApplyAll(Step(s, Head(seq).patch), Tail(seq))

Ordered(seq) == IF CausalOrder THEN seq ELSE SelectSeq(seq, IsAct) \o SelectSeq(seq, NotAct)
\* The node's fold over a parent state pv.
FoldOver(pv, r, seq) == ApplyAll(Step(Step(pv, pre.patch), r.patch), Ordered(seq))
PreState == Step(prev, pre.patch)
RecState == Step(PreState, rec.patch)
FoldOf(r, seq) == FoldOver(prev, r, seq)
Fold == FoldOf(rec, amends)
\* The state amendment i folds over, in causal order.
StateBefore(i) == ApplyAll(RecState, SubSeq(amends, 1, i - 1))
\* Only what card.logic wrote, in order (a migrated amendment holds old act patches, so it counts as logic).
IsLogic(a) == a.kind \in {"act", "migrated"}
LogicFold == ApplyAll(Apply(prev, pre.patch), SelectSeq(amends, IsLogic))
Migrated == \E i \in 1..Len(amends) : IsMigrated(amends[i])

\* The guard on record and setField writes.
Writable(p) == ~(AuthorityGuard /\ OwnedOps(p) /= {})

RecordProposals ==
  {[patch |-> {}, events |-> {"told"}]}
  \cup {[patch |-> {<<"gold", g>>}, events |-> {"told"}] : g \in {0, MaxGold}}
  \cup {[patch |-> {<<"potions", 0>>}, events |-> {"told"}]}
  \cup {[patch |-> {<<"sword", g>>, <<"sharp", FALSE>>}, events |-> {"lost"}] : g \in {"bow", "none"}}
  \cup {[patch |-> {<<"sharp", b>>}, events |-> {"told"}] : b \in BOOLEAN}
  \cup {[patch |-> {<<"slain", FALSE>>}, events |-> {"told"}]}

SetFieldOps == {<<"gold", MaxGold>>, <<"potions", 0>>, <<"sharp", TRUE>>}

Init ==
  /\ prev = Prev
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
  /\ Fits(Apply(PreState, p.patch))
  /\ Writable(p.patch)
  /\ LET wiped == [i \in 1..Len(amends) |-> IF IsAct(amends[i]) THEN [amends[i] EXCEPT !.events = {}] ELSE amends[i]]
         next == IF SplitSources THEN amends ELSE wiped
     IN
       /\ rec' = p
       /\ amends' = next
       /\ live' = FoldOf(p, next)
  /\ UNCHANGED <<prev, pre, nextSeq, log, pre0>>

(* session-act.ts act: on the branch head, on the folded state, seed from the node's counter; appended as an act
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
  /\ UNCHANGED <<prev, pre, rec, pre0>>

(* perform.ts setField on any node: validated against the node's folded state and the authority guard; appended as a
   setField amendment. Nothing else moves. *)
SetField(op) ==
  /\ Len(amends) < MaxAmend
  /\ OpValid(Fold, op)
  /\ Fits(Apply(Fold, {op}))
  /\ Writable({op})
  /\ LET e == [kind |-> "set", act |-> "none", roll |-> 0, seed |-> 0, patch |-> {op}, events |-> {}]
     IN /\ amends' = Append(amends, e)
        /\ log' = Append(amends, e)
  /\ live' = Apply(Fold, {op})
  /\ UNCHANGED <<prev, pre, rec, nextSeq, pre0>>

(* An ancestor's own write (its record rerun, a setField on it) moves the parent's state: the sword's branch switched,
   its sharpness gone with it. The node's facts stay as stored and fold anew over it: what the player sees now. *)
Ancestor(g) ==
  /\ prev' = [prev EXCEPT !.sword = g, !.sharp = FALSE]
  /\ live' = FoldOver(prev', rec, amends)
  /\ UNCHANGED <<pre, rec, amends, nextSeq, log, pre0>>

Next ==
  \/ \E g \in Gear : Ancestor(g)
  \/ \E p \in RecordProposals \cup {NoRec} : RunRecord(p)
  \/ \E a \in Acts, roll \in Rolls : Act(a, roll)
  \/ \E op \in SetFieldOps : SetField(op)

Spec == Init /\ [][Next]_vars

State == [gold : 0..MaxGold, potions : 0..MaxPotions, sword : Gear, sharp : BOOLEAN, slain : BOOLEAN]

TypeOK ==
  /\ pre.act \in Acts \cup {"none"}
  /\ Len(amends) <= MaxAmend
  /\ \A i \in 1..Len(amends) : amends[i].kind \in {"act", "set", "migrated"}
  /\ nextSeq \in 1..(MaxAmend + 2)
  /\ prev \in State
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
\* Every state the fold reaches fits the shape: a stale add into a switched branch never lands.
ShapeHolds == Fits(PreState) /\ Fits(Fold)

\* A source is dropped only when it would not fit: one that fits where it now falls lands whole.
DropsOnlyMisfits ==
  /\ Fits(Apply(prev, pre.patch)) => PreState = Apply(prev, pre.patch)
  /\ Fits(Apply(PreState, rec.patch)) => RecState = Apply(PreState, rec.patch)

SeedsDistinct ==
  LET actIdx == {i \in 1..Len(amends) : IsAct(amends[i])}
      old == IF Migrated THEN OldSeeds ELSE {}
      preSeed == IF pre.act /= "none" THEN {pre.seed} ELSE {}
  IN /\ \A i, j \in actIdx : i /= j => amends[i].seed /= amends[j].seed
     /\ \A i \in actIdx : amends[i].seed \notin (old \cup preSeed)

====
