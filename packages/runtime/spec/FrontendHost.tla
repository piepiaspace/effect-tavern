---------------------------- MODULE FrontendHost ----------------------------
(*
  Formal model of packages/runtime/src/frontend/host.ts (mountFrontendHost),
  history.ts (historyWindow, historyDelta, foldHistory), and
  assemble.ts (guest prelude: takeSnapshot, earlier, ack, resync).

  Models:
    - Host rAF-coalesced outbound pump (pendingSnapshot, schedulePump, drainToPort)
    - Snapshot transitions ("update" with HistoryDelta + merged(), "checkout", "resync")
    - Serialized command queue (rpcGate Semaphore(1)) with flush-before-ack
    - Command RPCs (success + RpcRefused stale-revision with snapshot)
    - Local `earlier` RPC (answerEarlier) beside the gate, interleaving with a command in flight and pushSnapshot /
      drainToPort (`previewAct` goes beside it too and touches no host state)
    - One flush is one port message (a `batch` when it holds several), so a snapshot here is a whole frame
    - Control signals bypassing rpcGate
    - Host close() racing with in-flight RPCs and queued rAF flushes
    - Bidirectional async FIFO MessagePort channels (h2g, g2h)
*)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS
  MaxRev,            \* Bound on story revisions (e.g., 2 or 3)
  MaxRpcs,           \* Bound on guest RPCs issued (e.g., 1 or 2)
  MaxControls,       \* Bound on guest control signals (e.g., 1)
  FlushOnAck,        \* TRUE in real host.ts:384,400; FALSE for mutation test
  GuestEarlierMode   \* "ref_eq"  = actual assemble.ts:301 (snap.history === held)
                     \* "head_eq" = candidate fix (snap.history[0].id === before)

VARIABLES
  \* --- Story / Host state (host.ts) ---
  hostRev,           \* Current authoritative story revision
  line,              \* host.ts:144 `line` (whole committed line, seq of turn IDs)
  held,              \* host.ts:146 `held` (history host believes guest will hold)
  heldAt,            \* host.ts:147 `heldAt` (revision of `held`)
  pendingSnapshot,   \* host.ts:148 `pendingSnapshot`: [tag |-> "none"] or [tag |-> "some", ...]
  closed,            \* host.ts:140 `closed`
  rpcPending,        \* RPCs received by host: commands waiting on rpcGate, reads being answered (set)
  rpcActive,         \* Single command currently holding rpcGate ([tag |-> "none"] or [tag |-> "rpc", ...])
  controlHandled,    \* Count of control signals handled by host
  controlBypassed,   \* TRUE if a control signal was handled while rpcActive.tag /= "none"
  postCloseSent,     \* TRUE if any message was sent to h2g after closed = TRUE

  \* --- Async FIFO MessagePort channels ---
  h2g,               \* Host -> Guest messages (FIFO seq)
  g2h,               \* Guest -> Host messages (FIFO seq)

  \* --- Guest state (assemble.ts) ---
  guestRev,          \* assemble.ts:52 `snap.revision`
  guestHistory,      \* assemble.ts:52 `snap.history`
  guestHistoryAt,    \* assemble.ts:55 `historyAt`
  guestHistGen,      \* JS array identity counter for `snap.history === held` (assemble.ts:301)
  guestPendingRpcs,  \* Map reqId -> metadata for in-flight RPCs on guest
  nextReqId,         \* assemble.ts:61 `nextReq`
  controlsSent,      \* Count of control signals sent by guest
  ackViolation       \* TRUE if an ack arrived before its required snapshot

vars == <<
  hostRev, line, held, heldAt, pendingSnapshot, closed,
  rpcPending, rpcActive, controlHandled, controlBypassed, postCloseSent,
  h2g, g2h,
  guestRev, guestHistory, guestHistoryAt, guestHistGen,
  guestPendingRpcs, nextReqId, controlsSent, ackViolation
>>

NoPending   == [tag |-> "none"]
NoDelta     == [tag |-> "none"]
AfreshDelta == [tag |-> "afresh"]
NoRpc       == [tag |-> "none"]

\* ---------------------------------------------------------------------------
\* Sequence / History helpers (mirroring history.ts and host.ts)
\* ---------------------------------------------------------------------------

Range(s) == { s[i] : i \in 1..Len(s) }

\* 1-based index of x in s, or 0 if absent
IndexOf(s, x) ==
  IF \E i \in 1..Len(s) : s[i] = x
  THEN CHOOSE i \in 1..Len(s) : s[i] = x /\ \A j \in 1..(i-1) : s[j] /= x
  ELSE 0

\* Filter elements of sequence s not in set S
RECURSIVE FilterNot(_, _)
FilterNot(s, S) ==
  IF s = <<>> THEN <<>>
  ELSE IF Head(s) \in S THEN FilterNot(Tail(s), S)
  ELSE <<Head(s)>> \o FilterNot(Tail(s), S)

\* historyWindow(l, 1) — window size 1 (history.ts:110)
Window1(l) == IF Len(l) <= 1 THEN l ELSE <<l[Len(l)]>>

\* Longest common prefix length of s1 (from 1) and s2 (from start)
RECURSIVE CommonPrefixLen(_, _, _)
CommonPrefixLen(s1, s2, start) ==
  IF s1 = <<>> \/ start > Len(s2) THEN 0
  ELSE IF Head(s1) = s2[start] THEN 1 + CommonPrefixLen(Tail(s1), s2, start + 1)
  ELSE 0

\* historyDelta(h, l, from, to) (history.ts:126-140)
HistoryDelta(h, l, from, to) ==
  IF h = <<>> THEN
    IF Len(l) > 0 THEN AfreshDelta
    ELSE [tag |-> "delta", from |-> from, to |-> to, dropped |-> {}, added |-> <<>>]
  ELSE
    LET start == IndexOf(l, h[1]) IN
    IF start = 0 THEN AfreshDelta
    ELSE
      LET k == CommonPrefixLen(h, l, start)
          droppedSeq == SubSeq(h, k + 1, Len(h))
          addedSeq   == SubSeq(l, start + k, Len(l))
      IN [tag |-> "delta", from |-> from, to |-> to,
          dropped |-> Range(droppedSeq), added |-> addedSeq]

IsEmptyDelta(d) == d.dropped = {} /\ d.added = <<>>

\* foldHistory(list, delta) (history.ts:145-152, assemble.ts:86-92)
FoldHistory(list, d) == FilterNot(list, d.dropped) \o d.added

\* merged(a, b) (host.ts:472-483)
MergedDelta(a, b) ==
  LET addedA    == Range(a.added)
      keptAdded == FilterNot(a.added, b.dropped)
      dropped   == a.dropped \cup (b.dropped \ addedA)
  IN [tag |-> "delta", from |-> a.from, to |-> b.to,
      dropped |-> dropped, added |-> keptAdded \o b.added]

\* ---------------------------------------------------------------------------
\* Host helpers: enqueueSnapshotTransition (host.ts:276-309)
\* ---------------------------------------------------------------------------

EnqueueResult(reason, newRev, newLine) ==
  LET afresh == IF pendingSnapshot.tag = "some" /\ pendingSnapshot.reason /= "update"
                THEN pendingSnapshot.reason ELSE "none"
      delta  == IF reason = "update" /\ afresh = "none"
                THEN HistoryDelta(held, newLine, heldAt, newRev)
                ELSE AfreshDelta
  IN IF reason /= "update" \/ afresh /= "none" \/ delta.tag = "afresh" THEN
       LET w == Window1(newLine)
           r == IF reason /= "update" THEN reason
                ELSE IF afresh /= "none" THEN afresh ELSE "resync"
       IN [held |-> w, heldAt |-> newRev,
           pending |-> [tag |-> "some", kind |-> "snapshot", reason |-> r, rev |-> newRev,
                        history |-> w, delta |-> NoDelta]]
     ELSE
       LET newHeld == FoldHistory(held, delta)
           queued  == IF pendingSnapshot.tag = "some" THEN pendingSnapshot.delta ELSE NoDelta
           comb    == IF queued.tag = "delta" THEN MergedDelta(queued, delta) ELSE delta
           outDelta == IF IsEmptyDelta(comb) /\ comb.from = comb.to THEN NoDelta ELSE comb
       IN [held |-> newHeld, heldAt |-> newRev,
           pending |-> [tag |-> "some", kind |-> "snapshot", reason |-> "update", rev |-> newRev,
                        history |-> <<>>, delta |-> outDelta]]

\* ---------------------------------------------------------------------------
\* Initial State
\* Initial story has 2 committed turns <<1, 2>> at revision 1, window = 1.
\* Both host and guest start with initialSnapshot (history = <<2>>, rev = 1).
\* ---------------------------------------------------------------------------
Init ==
  /\ hostRev = 1
  /\ line = <<1, 2>>
  /\ held = <<2>>
  /\ heldAt = 1
  /\ pendingSnapshot = NoPending
  /\ closed = FALSE
  /\ rpcPending = {}
  /\ rpcActive = NoRpc
  /\ controlHandled = 0
  /\ controlBypassed = FALSE
  /\ postCloseSent = FALSE
  /\ h2g = <<>>
  /\ g2h = <<>>
  /\ guestRev = 1
  /\ guestHistory = <<2>>
  /\ guestHistoryAt = 1
  /\ guestHistGen = 1
  /\ guestPendingRpcs = [r \in {} |-> {}]
  /\ nextReqId = 1
  /\ controlsSent = 0
  /\ ackViolation = FALSE

\* ---------------------------------------------------------------------------
\* Actions
\* ---------------------------------------------------------------------------

\* 1. Host pushes an external "update" snapshot (host.ts:448 pushSnapshot("update", ...))
HostPushUpdate ==
  /\ ~closed
  /\ hostRev < MaxRev
  /\ LET newRev  == hostRev + 1
         newTurn == hostRev + 2    \* rev 1-><<1,2>>, rev 2-><<1,2,3>>, rev 3-><<1,2,3,4>>
         newLine == Append(line, newTurn)
         res     == EnqueueResult("update", newRev, newLine)
     IN /\ hostRev' = newRev
        /\ line' = newLine
        /\ held' = res.held
        /\ heldAt' = res.heldAt
        /\ pendingSnapshot' = res.pending
  /\ UNCHANGED <<closed, rpcPending, rpcActive, controlHandled, controlBypassed, postCloseSent,
                 h2g, g2h, guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 2. Host pushes an external "update" that swipes/replaces the head turn (host.ts:448 pushSnapshot("update", ...))
\*    Exercises non-empty `dropped` in historyDelta and merged(queued, delta).
HostPushSwipeUpdate ==
  /\ ~closed
  /\ hostRev < MaxRev
  /\ Len(line) >= 2
  /\ LET newRev  == hostRev + 1
         newTurn == hostRev + 2
         newLine == Append(SubSeq(line, 1, Len(line) - 1), newTurn)
         res     == EnqueueResult("update", newRev, newLine)
     IN /\ hostRev' = newRev
        /\ line' = newLine
        /\ held' = res.held
        /\ heldAt' = res.heldAt
        /\ pendingSnapshot' = res.pending
  /\ UNCHANGED <<closed, rpcPending, rpcActive, controlHandled, controlBypassed, postCloseSent,
                 h2g, g2h, guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 3. Host pushes an external "checkout" snapshot (host.ts:448 pushSnapshot("checkout", ...))
HostPushCheckout ==
  /\ ~closed
  /\ hostRev < MaxRev
  /\ LET newRev  == hostRev + 1
         newTurn == hostRev + 2
         newLine == <<1, newTurn>>
         res     == EnqueueResult("checkout", newRev, newLine)
     IN /\ hostRev' = newRev
        /\ line' = newLine
        /\ held' = res.held
        /\ heldAt' = res.heldAt
        /\ pendingSnapshot' = res.pending
  /\ UNCHANGED <<closed, rpcPending, rpcActive, controlHandled, controlBypassed, postCloseSent,
                 h2g, g2h, guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 3. Host rAF pump fires and drains pendingSnapshot to port (host.ts:252-263, 196-250)
HostRafFlush ==
  /\ ~closed
  /\ pendingSnapshot.tag = "some"
  /\ h2g' = Append(h2g, pendingSnapshot)
  /\ pendingSnapshot' = NoPending
  /\ UNCHANGED <<hostRev, line, held, heldAt, closed, rpcPending, rpcActive,
                 controlHandled, controlBypassed, postCloseSent,
                 g2h, guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 4. Guest sends a `command` RPC (assemble.ts:171-182)
GuestSendCommand ==
  /\ nextReqId <= MaxRpcs
  /\ LET id  == nextReqId
         msg == [tag |-> "rpc", kind |-> "rpc", reqId |-> id, method |-> "command",
                 expectedRev |-> guestRev, before |-> 0]
     IN /\ g2h' = Append(g2h, msg)
        /\ guestPendingRpcs' = (id :> [method |-> "command", expectedRev |-> guestRev,
                                       before |-> 0, capturedGen |-> 0]) @@ guestPendingRpcs
        /\ nextReqId' = id + 1
  /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, closed, rpcPending, rpcActive,
                 controlHandled, controlBypassed, postCloseSent, h2g,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen, controlsSent, ackViolation>>

\* 5. Guest sends an `earlier` RPC (assemble.ts:297-306)
GuestSendEarlier ==
  /\ nextReqId <= MaxRpcs
  /\ Len(guestHistory) > 0
  /\ LET id     == nextReqId
         before == guestHistory[1]
         msg    == [tag |-> "rpc", kind |-> "rpc", reqId |-> id, method |-> "earlier",
                    expectedRev |-> 0, before |-> before]
     IN /\ g2h' = Append(g2h, msg)
        /\ guestPendingRpcs' = (id :> [method |-> "earlier", expectedRev |-> 0,
                                       before |-> before, capturedGen |-> guestHistGen]) @@ guestPendingRpcs
        /\ nextReqId' = id + 1
  /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, closed, rpcPending, rpcActive,
                 controlHandled, controlBypassed, postCloseSent, h2g,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen, controlsSent, ackViolation>>

\* 6. Guest sends a `control` signal (assemble.ts:309-319)
GuestSendControl ==
  /\ controlsSent < MaxControls
  /\ g2h' = Append(g2h, [kind |-> "control"])
  /\ controlsSent' = controlsSent + 1
  /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, closed, rpcPending, rpcActive,
                 controlHandled, controlBypassed, postCloseSent, h2g,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, ackViolation>>

\* 7. Host receives a message from g2h (host.ts:319-421 handleInbound)
HostRecvMsg ==
  /\ g2h /= <<>>
  /\ LET msg == Head(g2h) IN
     /\ g2h' = Tail(g2h)
     /\ IF closed THEN
          UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, rpcPending, rpcActive,
                      controlHandled, controlBypassed>>
        ELSE IF msg.kind = "control" THEN
          \* host.ts:346-348: handled immediately, bypassing rpcGate
          /\ controlHandled' = controlHandled + 1
          /\ controlBypassed' = (controlBypassed \/ rpcActive.tag /= "none")
          /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, rpcPending, rpcActive>>
        ELSE IF msg.kind = "resync" THEN
          \* host.ts:334-345: queues resync snapshot afresh from `line`
          LET w == Window1(line)
              r == IF pendingSnapshot.tag = "some" THEN pendingSnapshot.rev ELSE hostRev
          IN /\ held' = w
             /\ heldAt' = r
             /\ pendingSnapshot' = [tag |-> "some", kind |-> "snapshot", reason |-> "resync",
                                    rev |-> r, history |-> w, delta |-> NoDelta]
             /\ UNCHANGED <<hostRev, line, rpcPending, rpcActive, controlHandled, controlBypassed>>
        ELSE \* msg.kind = "rpc": forked fiber, a command's waiting on rpcGate, a read's not
          /\ rpcPending' = rpcPending \cup {msg}
          /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, rpcActive,
                         controlHandled, controlBypassed>>
  /\ UNCHANGED <<closed, postCloseSent, h2g, guestRev, guestHistory, guestHistoryAt,
                 guestHistGen, guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 8. Host acquires rpcGate for one waiting command (rpcGate.withPermits(1))
HostStartRpc ==
  /\ ~closed
  /\ rpcActive.tag = "none"
  /\ \E rpc \in rpcPending :
       /\ rpc.method = "command"
       /\ rpcActive' = rpc
       /\ rpcPending' = rpcPending \ {rpc}
  /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, closed,
                 controlHandled, controlBypassed, postCloseSent, h2g, g2h,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 9. Host finishes a `command` RPC successfully (host.ts:380-394 onSuccess)
HostFinishCommandOk ==
  /\ ~closed
  /\ rpcActive.tag = "rpc"
  /\ rpcActive.method = "command"
  /\ rpcActive.expectedRev = hostRev
  /\ hostRev < MaxRev
  /\ LET newRev  == hostRev + 1
         newTurn == hostRev + 2
         newLine == Append(line, newTurn)
         res     == EnqueueResult("update", newRev, newLine)
         ackMsg  == [kind |-> "ack", reqId |-> rpcActive.reqId, ok |-> TRUE,
                     needRev |-> newRev, entries |-> <<>>]
     IN /\ hostRev' = newRev
        /\ line' = newLine
        /\ held' = res.held
        /\ heldAt' = res.heldAt
        /\ rpcActive' = NoRpc
        /\ IF FlushOnAck THEN
             /\ h2g' = h2g \o <<res.pending, ackMsg>>
             /\ pendingSnapshot' = NoPending
           ELSE
             /\ h2g' = Append(h2g, ackMsg)
             /\ pendingSnapshot' = res.pending
  /\ UNCHANGED <<closed, rpcPending, controlHandled, controlBypassed, postCloseSent, g2h,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 10. Host refuses a stale `command` RPC with RpcRefused(stale-revision, snapshot) (host.ts:396-409 onFailure)
HostFinishCommandStale ==
  /\ ~closed
  /\ rpcActive.tag = "rpc"
  /\ rpcActive.method = "command"
  /\ rpcActive.expectedRev < hostRev
  /\ LET res    == EnqueueResult("update", hostRev, line)
         ackMsg == [kind |-> "ack", reqId |-> rpcActive.reqId, ok |-> FALSE,
                    needRev |-> hostRev, entries |-> <<>>]
     IN /\ held' = res.held
        /\ heldAt' = res.heldAt
        /\ rpcActive' = NoRpc
        /\ IF FlushOnAck THEN
             /\ h2g' = h2g \o <<res.pending, ackMsg>>
             /\ pendingSnapshot' = NoPending
           ELSE
             /\ h2g' = Append(h2g, ackMsg)
             /\ pendingSnapshot' = res.pending
  /\ UNCHANGED <<hostRev, line, closed, rpcPending, controlHandled, controlBypassed, postCloseSent, g2h,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 11. Host answers an `earlier` RPC locally, whatever command holds the gate (answerEarlier, onSuccess)
HostFinishEarlier ==
  /\ ~closed
  /\ \E rpc \in rpcPending :
     /\ rpc.method = "earlier"
     /\ rpcPending' = rpcPending \ {rpc}
     /\ LET before  == rpc.before
            at      == IndexOf(line, before)
            canLoad == (at > 1) /\ (Len(held) > 0) /\ (held[1] = before)
            entries == IF canLoad THEN <<line[at - 1]>> ELSE <<>>
            newHeld == IF canLoad THEN entries \o held ELSE held
            ackMsg  == [kind |-> "ack", reqId |-> rpc.reqId, ok |-> TRUE,
                        needRev |-> 0, entries |-> entries]
        IN /\ held' = newHeld
           /\ IF FlushOnAck /\ pendingSnapshot.tag = "some" THEN
                /\ h2g' = h2g \o <<pendingSnapshot, ackMsg>>
                /\ pendingSnapshot' = NoPending
              ELSE
                /\ h2g' = Append(h2g, ackMsg)
                /\ pendingSnapshot' = pendingSnapshot
  /\ UNCHANGED <<hostRev, line, heldAt, closed, rpcActive, controlHandled, controlBypassed, postCloseSent, g2h,
                 guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 12. Host closes the session (host.ts:462-466 close(), 411-419 onInterrupt)
HostClose ==
  /\ ~closed
  /\ closed' = TRUE
  /\ rpcActive' = NoRpc
  /\ rpcPending' = {}
  /\ pendingSnapshot' = NoPending
  \* In host.ts:375 `if (!closed) postToPort(port, m)` guards onInterrupt's ack, so nothing is posted.
  /\ UNCHANGED <<hostRev, line, held, heldAt, controlHandled, controlBypassed, postCloseSent,
                 h2g, g2h, guestRev, guestHistory, guestHistoryAt, guestHistGen,
                 guestPendingRpcs, nextReqId, controlsSent, ackViolation>>

\* 13. Guest receives a message from h2g (assemble.ts:95-169 applyHostMessage)
GuestRecvMsg ==
  /\ h2g /= <<>>
  /\ LET msg == Head(h2g) IN
     /\ h2g' = Tail(h2g)
     /\ IF msg.kind = "snapshot" THEN
          /\ guestRev' = msg.rev
          /\ IF msg.reason /= "update" THEN
               \* assemble.ts:98: afresh replaces snap.history (new array reference!)
               /\ guestHistory' = msg.history
               /\ guestHistoryAt' = msg.rev
               /\ guestHistGen' = guestHistGen + 1
               /\ UNCHANGED <<g2h, guestPendingRpcs, ackViolation>>
             ELSE IF msg.delta.tag = "none" THEN
               \* assemble.ts:100: keeps existing snap.history reference unchanged!
               /\ UNCHANGED <<guestHistory, guestHistoryAt, guestHistGen, g2h, guestPendingRpcs, ackViolation>>
             ELSE IF msg.delta.from /= guestHistoryAt THEN
               \* assemble.ts:101: delta mismatch -> keep history, request resync
               /\ g2h' = Append(g2h, [kind |-> "resync"])
               /\ UNCHANGED <<guestHistory, guestHistoryAt, guestHistGen, guestPendingRpcs, ackViolation>>
             ELSE
               \* assemble.ts:102-103: foldHistory allocates a NEW array reference!
               /\ guestHistory' = FoldHistory(guestHistory, msg.delta)
               /\ guestHistoryAt' = msg.delta.to
               /\ guestHistGen' = guestHistGen + 1
               /\ UNCHANGED <<g2h, guestPendingRpcs, ackViolation>>
        ELSE \* msg.kind = "ack" (assemble.ts:156-168, 300-305)
          /\ IF msg.reqId \in DOMAIN guestPendingRpcs THEN
               LET req == guestPendingRpcs[msg.reqId] IN
               /\ guestPendingRpcs' = [r \in (DOMAIN guestPendingRpcs \ {msg.reqId}) |-> guestPendingRpcs[r]]
               /\ IF req.method = "command" THEN
                    \* Flush-before-ack promise: guest must already have revision >= needRev!
                    /\ ackViolation' = (ackViolation \/ guestRev < msg.needRev)
                    /\ UNCHANGED <<guestRev, guestHistory, guestHistoryAt, guestHistGen, g2h>>
                  ELSE \* req.method = "earlier"
                    /\ LET canApply ==
                             IF GuestEarlierMode = "ref_eq"
                             THEN Len(msg.entries) > 0 /\ guestHistGen = req.capturedGen
                             ELSE Len(msg.entries) > 0 /\ Len(guestHistory) > 0 /\ guestHistory[1] = req.before
                       IN IF canApply THEN
                            /\ guestHistory' = msg.entries \o guestHistory
                            /\ guestHistGen' = guestHistGen + 1
                          ELSE
                            UNCHANGED <<guestHistory, guestHistGen>>
                    /\ UNCHANGED <<guestRev, guestHistoryAt, g2h, ackViolation>>
             ELSE
               UNCHANGED <<guestRev, guestHistory, guestHistoryAt, guestHistGen,
                           guestPendingRpcs, g2h, ackViolation>>
  /\ UNCHANGED <<hostRev, line, held, heldAt, pendingSnapshot, closed, rpcPending, rpcActive,
                 controlHandled, controlBypassed, postCloseSent, nextReqId, controlsSent>>

Next ==
  \/ HostPushUpdate
  \/ HostPushSwipeUpdate
  \/ HostPushCheckout
  \/ HostRafFlush
  \/ GuestSendCommand
  \/ GuestSendEarlier
  \/ GuestSendControl
  \/ HostRecvMsg
  \/ HostStartRpc
  \/ HostFinishCommandOk
  \/ HostFinishCommandStale
  \/ HostFinishEarlier
  \/ HostClose
  \/ GuestRecvMsg

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Invariants (Promises)
\* ---------------------------------------------------------------------------

\* P1: Flush-before-Ack — guest always receives the fresh snapshot before the RPC ack/refusal
FlushBeforeAck == ~ackViolation

\* P2: History Agreement When Quiescent — when the system is idle (not closed, no pending
\*     snapshot, no messages in flight, no active/pending RPCs), host's `held` must equal
\*     guest's `guestHistory` and revisions must match.
HistoryAgreementWhenQuiescent ==
  (~closed /\ pendingSnapshot.tag = "none" /\ h2g = <<>> /\ g2h = <<>>
   /\ rpcActive.tag = "none" /\ rpcPending = {})
  => (held = guestHistory /\ heldAt = guestHistoryAt /\ hostRev = guestRev)

\* P3: No Post-Close Sends — once closed, host never sends anything to port
NoPostCloseSend == ~postCloseSent

\* P4: Basic Type / Sanity Invariant
TypeOK ==
  /\ hostRev \in 1..MaxRev
  /\ guestRev \in 1..MaxRev
  /\ closed \in BOOLEAN
  /\ ackViolation \in BOOLEAN

=============================================================================
