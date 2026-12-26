---- MODULE SandboxBridge ----
EXTENDS Naturals, Sequences

(*
  Model-checks the QuickJS cross-sandbox Host <-> Worker <-> Guest RPC bridge:
  - Async RPC calls (id = 1..MaxCalls), pending counter, optional bridge budget/size failure.
  - Concurrent host tool execution with out-of-order replies.
  - Guest `early` reorder buffer + monotonic `nextReply` drain + `executePendingJobs`
    deadlock check (`pending = 0 /\ ~finished`).
  - Host teardown / cancellation ordering (`controller.abort()` before `withPort` release
    and `if (terminating) return` guard on `worker.postMessage`).

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/SandboxBridge.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/SandboxBridgeBroken.cfg packages/runtime/spec/SandboxBridge.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/runtime/src/sandbox/index.ts    : accept (L205-L254), finalize + withPort use/ensuring (L256-L286)
  - packages/runtime/src/sandbox/launcher.ts : withPort worker reply guard & release (L61-L103)
  - packages/runtime/src/sandbox/guest.ts    : bridge (L29-L52), drive (L53-L76), reply + early/nextReply (L112-L124)
  - packages/runtime/src/sandbox/prelude.ts  : serial / pending / host tool proxy (L92-L176)

  Bounds:
  - MaxCalls = 3 (~small exhaustive state space, runs in < 2s).
  - Leaves out console log byte budgets, QuickJS CPU/heap metering, and semaphore queuing.
*)

CONSTANTS
  MaxCalls,
  FixTeardownOrder \* TRUE: current code (abort inside withPort use + terminating guard in launcher.ts);
                   \* FALSE: pre-fix bug (abort outside withPort + unguarded worker.postMessage)

VARIABLES
  serial,               \* 0..MaxCalls: calls issued by QuickJS prelude
  callState,            \* [1..MaxCalls -> {"idle","toHost","running","toGuest","early","delivered","cancelled"}]
  guestPending,         \* 0..MaxCalls: guest.ts `pending` counter
  nextReply,            \* 1..(MaxCalls + 1): guest.ts `nextReply` monotonic drain cursor
  delivered,            \* Seq(1..MaxCalls): order of call IDs delivered to QuickJS `receive()`
  guestFinished,        \* BOOLEAN: guest.ts `finished`
  guestError,           \* "none" | "budget" | "deadlock" | "done"
  hostAborted,          \* BOOLEAN: index.ts `controller.signal.aborted`
  workerState,          \* "running" | "terminating" | "closed": launcher.ts worker lifecycle
  teardownPhase,        \* "active" | "aborted_before_release" | "releasing" | "done"
  repliedToTerminating  \* BOOLEAN: TRUE if worker.postMessage(reply) was called when workerState /= "running"

vars == <<
  serial, callState, guestPending, nextReply, delivered,
  guestFinished, guestError, hostAborted, workerState,
  teardownPhase, repliedToTerminating
>>

CallIds == 1..MaxCalls

CallPhases == {"idle", "toHost", "running", "toGuest", "early", "delivered", "cancelled"}

Init ==
  /\ serial = 0
  /\ callState = [id \in CallIds |-> "idle"]
  /\ guestPending = 0
  /\ nextReply = 1
  /\ delivered = <<>>
  /\ guestFinished = FALSE
  /\ guestError = "none"
  /\ hostAborted = FALSE
  /\ workerState = "running"
  /\ teardownPhase = "active"
  /\ repliedToTerminating = FALSE

\* prelude.ts:168-175 + guest.ts:35-40 — Guest issues RPC call `serial + 1` and increments `pending`.
GuestIssueCall ==
  /\ ~guestFinished
  /\ workerState = "running"
  /\ serial < MaxCalls
  /\ LET id == serial + 1
     IN /\ serial' = id
        /\ guestPending' = guestPending + 1
        /\ callState' = [callState EXCEPT ![id] = "toHost"]
  /\ UNCHANGED <<nextReply, delivered, guestFinished, guestError, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* guest.ts:36-38, 49-50 — `bridge()` rejects call on budget/size limit before incrementing `pending`.
GuestBridgeBudgetFail ==
  /\ ~guestFinished
  /\ workerState = "running"
  /\ serial < MaxCalls
  /\ guestFinished' = TRUE
  /\ guestError' = "budget"
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* prelude.ts:194,201 + guest.ts:46-47 — Script settles with "done" (even if background calls remain pending).
GuestFinishDone ==
  /\ ~guestFinished
  /\ workerState = "running"
  /\ guestFinished' = TRUE
  /\ guestError' = "done"
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* guest.ts:61-62 — `drive()` finishes `executePendingJobs` and checks `if (!finished && !pending)` deadlock.
GuestDeadlockCheck ==
  /\ ~guestFinished
  /\ workerState = "running"
  /\ guestPending = 0
  /\ guestFinished' = TRUE
  /\ guestError' = "deadlock"
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* index.ts:205-252 — Host `accept({ kind: "call", id })` starts tool execution if not aborted.
HostAcceptCall(id) ==
  /\ id \in CallIds
  /\ callState[id] = "toHost"
  /\ ~hostAborted
  /\ workerState = "running"
  /\ callState' = [callState EXCEPT ![id] = "running"]
  /\ UNCHANGED <<serial, guestPending, nextReply, delivered, guestFinished, guestError, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* index.ts:236-248 + launcher.ts:91-93 — In-flight host tool settles in ANY order and calls `port.reply`.
HostToolSettle(id) ==
  /\ id \in CallIds
  /\ callState[id] = "running"
  /\ IF hostAborted THEN
       /\ callState' = [callState EXCEPT ![id] = "cancelled"]
       /\ UNCHANGED repliedToTerminating
     ELSE IF workerState = "running" THEN
       /\ callState' = [callState EXCEPT ![id] = "toGuest"]
       /\ UNCHANGED repliedToTerminating
     ELSE
       \* Host is NOT aborted yet, but worker is already terminating/closed.
       /\ callState' = [callState EXCEPT ![id] = "cancelled"]
       /\ repliedToTerminating' = IF FixTeardownOrder THEN repliedToTerminating ELSE TRUE
  /\ UNCHANGED <<serial, guestPending, nextReply, delivered, guestFinished, guestError, hostAborted, workerState, teardownPhase>>

\* guest.ts:112-113 — Worker delivers reply `id` to guest `early` reorder map.
GuestReceiveReply(id) ==
  /\ id \in CallIds
  /\ callState[id] = "toGuest"
  /\ workerState = "running"
  /\ callState' = [callState EXCEPT ![id] = "early"]
  /\ UNCHANGED <<serial, guestPending, nextReply, delivered, guestFinished, guestError, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* guest.ts:114-123 — Guest drains `early.get(nextReply)`, decrements `pending`, and delivers to QuickJS.
GuestDrainNextReply ==
  /\ ~guestFinished
  /\ workerState = "running"
  /\ nextReply <= MaxCalls
  /\ callState[nextReply] = "early"
  /\ callState' = [callState EXCEPT ![nextReply] = "delivered"]
  /\ nextReply' = nextReply + 1
  /\ guestPending' = guestPending - 1
  /\ delivered' = Append(delivered, nextReply)
  /\ UNCHANGED <<serial, guestFinished, guestError, hostAborted, workerState, teardownPhase, repliedToTerminating>>

\* index.ts:256-286 — Cancellation, wall timeout, or `done` triggers teardown.
\* Fixed: inner `Effect.ensuring` calls `controller.abort()` BEFORE `withPort` release starts.
\* Broken: `withPort` release starts terminating worker while `controller.signal.aborted` is still FALSE.
HostBeginTeardown ==
  /\ teardownPhase = "active"
  /\ IF FixTeardownOrder THEN
       /\ hostAborted' = TRUE
       /\ teardownPhase' = "aborted_before_release"
       /\ UNCHANGED workerState
     ELSE
       /\ workerState' = "terminating"
       /\ teardownPhase' = "releasing"
       /\ UNCHANGED hostAborted
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, guestFinished, guestError, repliedToTerminating>>

\* launcher.ts:94-100 — `withPort` release sets `terminating = true`, sets stop bit, terminates worker, awaits `close`.
WorkerBeginRelease ==
  /\ teardownPhase = "aborted_before_release"
  /\ workerState' = "terminating"
  /\ teardownPhase' = "releasing"
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, guestFinished, guestError, hostAborted, repliedToTerminating>>

\* launcher.ts:70-74,100 + index.ts:280-285 — Worker `"close"` fires; outer `Effect.ensuring` runs `controller.abort()`.
WorkerFinishClose ==
  /\ teardownPhase = "releasing"
  /\ workerState = "terminating"
  /\ workerState' = "closed"
  /\ teardownPhase' = "done"
  /\ hostAborted' = TRUE
  /\ UNCHANGED <<serial, callState, guestPending, nextReply, delivered, guestFinished, guestError, repliedToTerminating>>

Next ==
  \/ GuestIssueCall
  \/ GuestBridgeBudgetFail
  \/ GuestFinishDone
  \/ GuestDeadlockCheck
  \/ \E id \in CallIds : HostAcceptCall(id)
  \/ \E id \in CallIds : HostToolSettle(id)
  \/ \E id \in CallIds : GuestReceiveReply(id)
  \/ GuestDrainNextReply
  \/ HostBeginTeardown
  \/ WorkerBeginRelease
  \/ WorkerFinishClose

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ serial \in 0..MaxCalls
  /\ callState \in [CallIds -> CallPhases]
  /\ guestPending \in 0..MaxCalls
  /\ nextReply \in 1..(MaxCalls + 1)
  /\ Len(delivered) <= MaxCalls
  /\ \A i \in 1..Len(delivered) : delivered[i] \in CallIds
  /\ guestFinished \in BOOLEAN
  /\ guestError \in {"none", "budget", "deadlock", "done"}
  /\ hostAborted \in BOOLEAN
  /\ workerState \in {"running", "terminating", "closed"}
  /\ teardownPhase \in {"active", "aborted_before_release", "releasing", "done"}
  /\ repliedToTerminating \in BOOLEAN

\* No `worker.postMessage({ kind: "reply", ... })` is ever called on a terminating or closed worker.
NoReplyToTerminatingWorker ==
  ~repliedToTerminating

\* `controller.abort()` must already have fired before `withPort` begins worker teardown.
AbortBeforeTeardown ==
  (workerState /= "running") => hostAborted

\* `guest.ts` `pending` counter never underflows.
PendingNonNegative ==
  guestPending >= 0

\* Guest never reports a deadlock ("no host call is pending") while any issued call is still unsettled.
NoFalseDeadlock ==
  (guestError = "deadlock") => (\A id \in 1..serial : callState[id] = "delivered")

\* Replies are always delivered to QuickJS in strictly monotonic issue order 1, 2, ..., k.
ReplyOrderPreserved ==
  \A i \in 1..Len(delivered) : delivered[i] = i

====
