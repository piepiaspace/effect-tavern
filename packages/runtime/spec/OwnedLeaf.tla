---- MODULE OwnedLeaf ----
EXTENDS Naturals, Sequences

(*
  Model-checks who writes an owned leaf inside a container no one marked (#348, state-authority.ts): a nullable boss
  holding hp, "x-authority": "logic". The container is record's and the player's: they write it whole (a wolf, hp left
  out or restated) or null it. hp lives and dies with the wolf; while it lives it is card.logic's. A non-logic write is
  stored as given, less the owned value it restated, and completed wherever it folds: hp keeps what stands there, else
  takes its default. card.logic's act sets hp. An ancestor's own writes move the parent's state under the node.

  Run:
    timeout 90 everystate -workers 2 packages/runtime/spec/OwnedLeaf.tla
    timeout 90 everystate -workers 2 -config packages/runtime/spec/OwnedLeafBroken.cfg packages/runtime/spec/OwnedLeaf.tla
    # or: vp run verify:spec

  Code mapping:
  - runtime/src/state-authority.ts : landOp write mode (a carried hp must be what completion gives; the kept op leaves
                                     a restated hp out) -> Write, Kept; landOp fold mode, foldOthers -> Land
  - runtime/src/capabilities/world.ts, perform.ts : setField completed and kept as given -> Write
  - runtime/src/derived.ts         : foldIn lands each source in order over the parent's state -> Fold
  - runtime/src/session-act.ts     : an act on the node, card.logic's, replayed as stored -> Act

  Constants (TRUE is the design rule; the Broken cfg turns both off):
  - CompleteOwned : a stored non-logic write lands completed on the state it lands on (FALSE: replayed bare)
  - AsAuthored    : a non-logic write is kept as given (FALSE: as the change it made, JsonPatch.get: a wolf rewritten
                    over a wolf keeps no op on the boss, so nothing of it stands once an ancestor takes the wolf away)
*)

CONSTANTS CompleteOwned, AsAuthored

VARIABLES
  prev,   \* the parent's state [boss, hp], moved by its ancestors' own writes
  facts   \* the node's facts in the order they happened: at most one write and one act

vars == <<prev, facts>>

Absent == 2  \* hp while no wolf holds it
Omit == 3    \* a wolf written whole with hp left out
Default == 1
Hps == {0, 1}

\* The authored intent of a write, its kept form, and an act: [kind, op, hp].
\* foldOthers: a whole write landed on s, completed or bare.
Land(s, w) ==
  IF w.op = "none" THEN [boss |-> "none", hp |-> Absent]
  ELSE IF w.op = "keep" THEN s
  ELSE [boss |-> "wolf",
        hp |-> IF CompleteOwned
               THEN IF s.boss = "wolf" THEN s.hp ELSE IF w.hp /= Omit THEN w.hp ELSE Default
               ELSE IF w.hp /= Omit THEN w.hp ELSE Absent]
\* What the rules give: the wolf keeps hp where one stands, else its default; null takes it away.
Rule(s, w) ==
  IF w.intent = "none" THEN [boss |-> "none", hp |-> Absent]
  ELSE [boss |-> "wolf", hp |-> IF s.boss = "wolf" THEN s.hp ELSE Default]
\* card.logic's act: hp set while a wolf holds it (its path gone otherwise).
Hit(s, a) == IF s.boss = "wolf" THEN [s EXCEPT !.hp = a.hp] ELSE s

RECURSIVE FoldWith(_, _, _)
FoldWith(s, seq, rule) ==
  IF seq = <<>> THEN s
  ELSE LET f == Head(seq)
           n == IF f.kind = "act" THEN Hit(s, f) ELSE IF rule THEN Rule(s, f) ELSE Land(s, f)
       IN FoldWith(n, Tail(seq), rule)
Fold == FoldWith(prev, facts, FALSE)
Right == FoldWith(prev, facts, TRUE)

Has(kind) == \E i \in 1..Len(facts) : facts[i].kind = kind

Init ==
  /\ prev \in {[boss |-> "wolf", hp |-> h] : h \in Hps} \cup {[boss |-> "none", hp |-> Absent]}
  /\ facts = <<>>

(* setField (or record's draft) on the node: the wolf written whole, hp left out or restated as completion gives it
   (anything else is refused), or null. Kept as given less the restated hp; or, AsAuthored off, as the change it made. *)
Write(op, h) ==
  /\ ~Has("write")
  /\ op = "wolf" => h \in {Omit, IF Fold.boss = "wolf" THEN Fold.hp ELSE Default}
  /\ LET kept == IF AsAuthored THEN (IF op = "wolf" THEN Omit ELSE h)
                 ELSE IF op = "wolf" /\ Fold.boss = "wolf" THEN Omit
                 ELSE IF op = "wolf" THEN Default ELSE Absent
         stored == IF ~AsAuthored /\ op = "wolf" /\ Fold.boss = "wolf" THEN "keep" ELSE op
     IN facts' = Append(facts, [kind |-> "write", intent |-> op, op |-> stored, hp |-> kept])
  /\ UNCHANGED prev

\* card.logic's act on the node, while a wolf stands: hp set, stored as a fact.
Act(h) ==
  /\ ~Has("act")
  /\ Fold.boss = "wolf"
  /\ facts' = Append(facts, [kind |-> "act", intent |-> "act", op |-> "act", hp |-> h])
  /\ UNCHANGED prev

\* An ancestor's own write (its act, its normalize, the player's edit there) moves the parent's state.
Ancestor(b, h) ==
  /\ prev' = IF b = "none" THEN [boss |-> "none", hp |-> Absent] ELSE [boss |-> "wolf", hp |-> h]
  /\ UNCHANGED facts

Next ==
  \/ \E op \in {"wolf", "none"}, h \in Hps \cup {Omit} : Write(op, h)
  \/ \E h \in Hps : Act(h)
  \/ \E b \in {"wolf", "none"}, h \in Hps : Ancestor(b, h)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ prev \in [boss : {"wolf", "none"}, hp : Hps \cup {Absent}]
  /\ Len(facts) <= 2

\* The wolf is there exactly while hp is.
Shape == (Fold.boss = "none") <=> (Fold.hp = Absent)

\* A whole write stays whole: the boss is what the node's write made it, whatever the parent holds now.
WholeStands == Fold.boss = Right.boss

\* hp is only ever what card.logic wrote (on the node or an ancestor) or what completion gave: the value that stood,
\* else the default.
LeafByRule == Fold.hp = Right.hp

====
