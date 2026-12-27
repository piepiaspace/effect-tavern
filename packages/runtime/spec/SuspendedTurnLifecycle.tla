-------------------- MODULE SuspendedTurnLifecycle --------------------
EXTENDS Naturals, FiniteSets

(** Coupled five-layer lifecycle for a suspended AgentCore chat turn:
    SQLite `node.status` + `agent_checkpoint` generation + diskSlots vs memSlots for a 3-slot batch
    [A(auto), B(approval), C(approval)] + RunGate interactive answerers + process crash/orphan sweep +
    two-phase live approve (atomic pending+clear -> execute) + cold resume + cold/live stop.
    Run: everystate -workers auto packages/runtime/spec/SuspendedTurnLifecycle.tla *)

CONSTANTS FixStepBoundary, FixDisconnect
Slots == {1, 2, 3}
NONE == 0
Gens == 0..4

VARIABLES nodeStatus, checkpointGen, diskSlots, memSlots, execCount, fiber, activeSlot, answerers, disconnected
vars == <<nodeStatus, checkpointGen, diskSlots, memSlots, execCount, fiber, activeSlot, answerers, disconnected>>

Init ==
  /\ nodeStatus = "pending"
  /\ checkpointGen = NONE
  /\ diskSlots = [s \in Slots |-> "queued"]
  /\ memSlots = [s \in Slots |-> "queued"]
  /\ execCount = [s \in Slots |-> 0]
  /\ fiber = "running_batch"
  /\ activeSlot = NONE
  /\ answerers = 1
  /\ disconnected = FALSE

RunAutoSlot ==
  /\ fiber = "running_batch"
  /\ memSlots[1] = "queued"
  /\ execCount[1] < 2
  /\ memSlots' = [memSlots EXCEPT ![1] = "completed"]
  /\ execCount' = [execCount EXCEPT ![1] = @ + 1]
  /\ UNCHANGED <<nodeStatus, checkpointGen, diskSlots, fiber, activeSlot, answerers, disconnected>>

SuspendAt(s) ==
  /\ s \in {2, 3}
  /\ fiber = "running_batch"
  /\ memSlots[s] = "queued"
  /\ memSlots[s - 1] = "completed"
  /\ checkpointGen < 4
  /\ LET nextSlots == [memSlots EXCEPT ![s] = "awaiting_input"] IN
     /\ nodeStatus' = "suspended"
     /\ checkpointGen' = checkpointGen + 1
     /\ diskSlots' = nextSlots
     /\ memSlots' = nextSlots
     /\ fiber' = "waiting_ask"
     /\ activeSlot' = NONE
     /\ disconnected' = FALSE
     /\ UNCHANGED <<execCount, answerers>>

Disconnect ==
  /\ fiber = "waiting_ask"
  /\ answerers = 1
  /\ answerers' = 0
  /\ UNCHANGED <<nodeStatus, checkpointGen, diskSlots, memSlots, execCount, fiber, activeSlot, disconnected>>

HandleUnanswered ==
  /\ fiber = "waiting_ask"
  /\ answerers = 0
  /\ IF FixDisconnect THEN
       /\ fiber' = "idle"
       /\ activeSlot' = NONE
       /\ disconnected' = TRUE
       /\ UNCHANGED <<nodeStatus, checkpointGen, diskSlots, memSlots, execCount, answerers>>
     ELSE
       /\ LET aborted == [k \in Slots |-> IF diskSlots[k] \in {"queued", "awaiting_input"} THEN "aborted" ELSE diskSlots[k]] IN
          /\ nodeStatus' = "stopped"
          /\ checkpointGen' = NONE
          /\ diskSlots' = aborted
          /\ memSlots' = aborted
          /\ fiber' = "idle"
          /\ activeSlot' = NONE
          /\ disconnected' = TRUE
          /\ UNCHANGED <<execCount, answerers>>

Reconnect ==
  /\ answerers = 0
  /\ fiber \in {"idle", "waiting_ask"}
  /\ answerers' = 1
  /\ UNCHANGED <<nodeStatus, checkpointGen, diskSlots, memSlots, execCount, fiber, activeSlot, disconnected>>

ClaimLiveApprove(s) ==
  /\ s \in {2, 3}
  /\ fiber = "waiting_ask"
  /\ answerers = 1
  /\ memSlots[s] = "awaiting_input"
  /\ nodeStatus' = IF FixStepBoundary THEN "pending" ELSE nodeStatus
  /\ checkpointGen' = IF FixStepBoundary THEN NONE ELSE checkpointGen
  /\ diskSlots' = IF FixStepBoundary THEN [memSlots EXCEPT ![s] = "queued"] ELSE diskSlots
  /\ fiber' = "executing_approved"
  /\ activeSlot' = s
  /\ disconnected' = FALSE
  /\ UNCHANGED <<memSlots, execCount, answerers>>

ClaimColdResume(s) ==
  /\ s \in {2, 3}
  /\ fiber = "idle"
  /\ nodeStatus = "suspended"
  /\ checkpointGen # NONE
  /\ diskSlots[s] = "awaiting_input"
  /\ nodeStatus' = "pending"
  /\ checkpointGen' = NONE
  /\ diskSlots' = [diskSlots EXCEPT ![s] = "queued"]
  /\ memSlots' = diskSlots
  /\ fiber' = "executing_approved"
  /\ activeSlot' = s
  /\ answerers' = 1
  /\ disconnected' = FALSE
  /\ UNCHANGED execCount

CompleteApproved ==
  /\ fiber = "executing_approved"
  /\ activeSlot \in {2, 3}
  /\ execCount[activeSlot] < 2
  /\ memSlots' = [memSlots EXCEPT ![activeSlot] = "completed"]
  /\ execCount' = [execCount EXCEPT ![activeSlot] = @ + 1]
  /\ fiber' = "running_batch"
  /\ activeSlot' = NONE
  /\ UNCHANGED <<nodeStatus, checkpointGen, diskSlots, answerers, disconnected>>

StepBoundary ==
  /\ fiber = "running_batch"
  /\ \A s \in Slots : memSlots[s] = "completed"
  /\ nodeStatus' = IF FixStepBoundary THEN "pending" ELSE nodeStatus
  /\ checkpointGen' = NONE
  /\ diskSlots' = memSlots
  /\ fiber' = "running_next_step"
  /\ activeSlot' = NONE
  /\ disconnected' = FALSE
  /\ UNCHANGED <<memSlots, execCount, answerers>>

SettleGenerated ==
  /\ fiber = "running_next_step"
  /\ nodeStatus' = "generated"
  /\ checkpointGen' = NONE
  /\ diskSlots' = memSlots
  /\ fiber' = "idle"
  /\ activeSlot' = NONE
  /\ disconnected' = FALSE
  /\ UNCHANGED <<memSlots, execCount, answerers>>

StopWhileSuspended ==
  /\ nodeStatus = "suspended"
  /\ checkpointGen # NONE
  /\ fiber \in {"idle", "waiting_ask"}
  /\ LET aborted == [k \in Slots |-> IF diskSlots[k] \in {"queued", "awaiting_input"} THEN "aborted" ELSE diskSlots[k]] IN
     /\ nodeStatus' = "stopped"
     /\ checkpointGen' = NONE
     /\ diskSlots' = aborted
     /\ memSlots' = aborted
     /\ fiber' = "idle"
     /\ activeSlot' = NONE
     /\ disconnected' = FALSE
     /\ UNCHANGED <<execCount, answerers>>

ProcessCrashAndSweep ==
  /\ fiber # "idle"
  /\ fiber' = "idle"
  /\ activeSlot' = NONE
  /\ answerers' = 0
  /\ disconnected' = FALSE
  /\ nodeStatus' = IF nodeStatus = "pending" THEN "failed" ELSE nodeStatus
  /\ memSlots' = diskSlots
  /\ UNCHANGED <<checkpointGen, diskSlots, execCount>>

Next ==
  \/ RunAutoSlot
  \/ \E s \in {2, 3} : SuspendAt(s)
  \/ Disconnect
  \/ HandleUnanswered
  \/ Reconnect
  \/ \E s \in {2, 3} : ClaimLiveApprove(s)
  \/ \E s \in {2, 3} : ClaimColdResume(s)
  \/ CompleteApproved
  \/ StepBoundary
  \/ SettleGenerated
  \/ StopWhileSuspended
  \/ ProcessCrashAndSweep

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ nodeStatus \in {"pending", "suspended", "generated", "stopped", "failed"}
  /\ checkpointGen \in Gens
  /\ diskSlots \in [Slots -> {"queued", "awaiting_input", "completed", "aborted"}]
  /\ memSlots \in [Slots -> {"queued", "awaiting_input", "completed", "aborted"}]
  /\ execCount \in [Slots -> 0..2]
  /\ fiber \in {"idle", "running_batch", "waiting_ask", "executing_approved", "running_next_step"}
  /\ activeSlot \in {NONE, 2, 3}
  /\ answerers \in 0..1
  /\ disconnected \in BOOLEAN

Quiescent == fiber = "idle"

NoZombieSuspended ==
  (Quiescent /\ nodeStatus = "suspended") =>
    (checkpointGen # NONE /\ \E s \in Slots : diskSlots[s] = "awaiting_input")

DisconnectPreservesSuspension ==
  disconnected => (nodeStatus = "suspended" /\ checkpointGen # NONE)

CompletedPrefixIdempotent ==
  \A s \in Slots : execCount[s] <= 1

NoAbortedWhileSuspended ==
  nodeStatus = "suspended" => \A s \in Slots : diskSlots[s] # "aborted"

=======================================================================
