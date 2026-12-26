-------------------- MODULE CheckpointClaim --------------------
EXTENDS Naturals, FiniteSets

(** A suspended chat checkpoint has one generation. Two answerers may race to resume it, but the SQLite generation CAS
    admits only one claim. A second claim with the same generation is stale and cannot replay the tool batch. *)

CONSTANTS Answerers, UseGenerationCAS

VARIABLES generation, state, owner, claims, applied
vars == <<generation, state, owner, claims, applied>>

Init ==
  /\ generation = 0
  /\ state = "suspended"
  /\ owner = "none"
  /\ claims = 0
  /\ applied = 0

Claim(answerer) ==
  /\ answerer \in Answerers
  /\ state \in {"suspended", "claimed"}
  /\ claims < 2
  /\ IF UseGenerationCAS THEN state = "suspended" /\ generation = 0 ELSE TRUE
  /\ generation' = generation + 1
  /\ state' = "claimed"
  /\ owner' = answerer
  /\ claims' = claims + 1
  /\ UNCHANGED applied

Resume(answerer) ==
  /\ state = "claimed"
  /\ owner = answerer
  /\ state' = "resumed"
  /\ applied' = applied + 1
  /\ UNCHANGED <<generation, owner, claims>>

Next == \/ \E answerer \in Answerers : Claim(answerer)
        \/ \E answerer \in Answerers : Resume(answerer)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ generation \in 0..2
  /\ state \in {"suspended", "claimed", "resumed"}
  /\ owner \in Answerers \cup {"none"}
  /\ claims \in 0..2
  /\ applied \in 0..1

OneClaim == claims <= 1
OneResume == applied <= 1
ClaimHasOwner == state = "claimed" => owner \in Answerers

=================================================================
