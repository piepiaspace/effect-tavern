---------------------- MODULE AgentBatch ----------------------
EXTENDS Naturals, FiniteSets

(** A three-call batch settles in order. The first successful terminal call closes every later queued slot, and no closed
    slot may run. This covers the batch boundary where a completion tool must not be followed by another side effect. *)

CONSTANTS CloseTail
Slots == {1, 2, 3}

VARIABLES state, started, terminalAt, committed
vars == <<state, started, terminalAt, committed>>

Init ==
  /\ state = [slot \in Slots |-> "queued"]
  /\ started = {}
  /\ terminalAt = 0
  /\ committed = {}

Start(slot) ==
  /\ slot \in Slots
  /\ terminalAt = 0
  /\ state[slot] = "queued"
  /\ IF slot = 1 THEN TRUE ELSE state[slot - 1] = "completed"
  /\ state' = [state EXCEPT ![slot] = "running"]
  /\ started' = started \cup {slot}
  /\ UNCHANGED <<terminalAt, committed>>

Complete(slot, seals) ==
  /\ slot \in Slots
  /\ state[slot] = "running"
  /\ state' =
       IF seals /\ CloseTail
       THEN [next \in Slots |-> IF next < slot THEN state[next]
                               ELSE IF next = slot THEN "completed" ELSE "aborted"]
       ELSE [state EXCEPT ![slot] = "completed"]
  /\ terminalAt' = IF seals THEN slot ELSE terminalAt
  /\ committed' = IF seals THEN committed \cup {slot} ELSE committed
  /\ UNCHANGED started

Next == \/ \E slot \in Slots : Start(slot)
        \/ \E slot \in Slots : \E seals \in BOOLEAN : Complete(slot, seals)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ state \in [Slots -> {"queued", "running", "completed", "aborted"}]
  /\ started \subseteq Slots
  /\ terminalAt \in 0..3
  /\ committed \subseteq Slots

AtMostOneCommit == Cardinality(committed) <= 1
NoRerun == started = {slot \in Slots : state[slot] \in {"running", "completed"}}
TailClosed == terminalAt # 0 => \A slot \in Slots : slot > terminalAt => state[slot] = "aborted" /\ slot \notin started

=================================================================
