---------------------------- MODULE ClientStream ----------------------------
(*
  Formal model of the Effect Tavern client-side turn/SSE event, reconnect,
  and optimistic checkout state machine.

  Source files modeled:
    - packages/client/src/turn-state.ts   (working, latestViewsReady, atoms)
    - packages/client/src/story-events.ts (apply, written, clear, settle, dismiss)
    - packages/client/src/wire.ts         (listen, openStreams, streamEnd)
    - packages/client/src/turn.ts         (createTurn: go, start, checkout, cut, reconnect, abandon)
    - packages/client/src/host.ts         (whenActive synchronous vs async callback)
    - packages/client/src/turn-landed.ts  (grew, answered)
    - packages/client/src/composition.ts  (withdraw)

  Config flags (set FALSE to match the exact current TypeScript code):
    - FixWhenActiveOrder : fixes turn.ts:98 where synchronous whenActive()
                           returns () => {} and overwrites `waiting` after
                           reconnect() -> quiet() already cleared it.
    - FixStaleCheckout   : fixes turn.ts:173-177 / wire.ts:771 where a
                           stale-revision refusal on checkout skips error
                           emission and leaves optimistic log + pendingCheckout
                           dangling.
    - BreakStreamEnd     : mutation flag (TRUE = broken) that omits clearing
                           stage on streamEnd to verify invariants catch bugs.
*)
EXTENDS Naturals

CONSTANTS
  MaxActions,             \* bound on client-initiated actions (e.g. 1 or 2)
  MaxDrops,               \* bound on transport stream drops (e.g. 2)
  FixWhenActiveOrder,     \* FALSE = exact code (turn.ts:98 + host.ts:130)
  FixStaleCheckout,       \* FALSE = exact code (turn.ts:173 + wire.ts:771)
  FixReconnectingAttach,  \* FALSE = exact code (turn.ts:110,140: reconnecting never cleared when attach succeeds)
  BreakStreamEnd          \* FALSE = exact code; TRUE = mutation to test invariants

Nodes == {"N1", "N2", "N3"}
OptNodes == {"NONE", "N1", "N2", "N3"}

VARIABLES
  \* --- Client reactive store (turn-state.ts & story-events.ts) ---
  logHead,           \* current head in client log
  logN3,             \* "absent" | "pending" | "done"
  logDemandDone,     \* BOOLEAN: whether client log has demand result on N1
  logOptimistic,     \* isOptimisticCheckout(log) (turn-state.ts:89,97)
  draft,             \* "none" | "fresh" | "attached"
  stage,             \* "none" | "narrate" | "record"
  runNode,           \* "NONE" | "N1" | "N3"
  written,           \* "NONE" | "N3" (story-events.ts:27)
  error,             \* "none" | "err"
  lost,              \* BOOLEAN (turn-state.ts:69)
  demanded,          \* "NONE" | "N1" (turn-state.ts:71)
  openStreams,       \* 0..1 (turn-state.ts:75)
  composerWithdrawn, \* BOOLEAN: whether withdraw() put line back in composer

  \* --- Optimistic checkout closure state (turn.ts:86,196-234) ---
  pendingCheckout,   \* BOOLEAN
  baseHead,          \* "N1" | "N2"
  targetHead,        \* "N1" | "N2"
  checkoutTarget,    \* "NONE" | "N1" | "N2" (turn-state.ts:90)

  \* --- Reconnect & stream transport state (turn.ts:77-141, wire.ts:703-778) ---
  pageActive,        \* host.ts:124 shown() && focused()
  waitingFlag,       \* BOOLEAN: truthiness of `waiting` var in turn.ts:79,96
  waitingQueued,     \* BOOLEAN: whether a real host.ts callback is queued
  reconnecting,      \* BOOLEAN (turn.ts:85)
  reconnState,       \* "idle" | "fetchingBeforeAttach" | "fetchingOver"
  streamState,       \* "none" | "connecting" | "open"
  streamKind,        \* "none" | "send" | "attach"
  streamAction,      \* "none" | "advance" | "demand" | "checkout"
  heard,             \* BOOLEAN (wire.ts:707)
  asked,             \* "none" | "advance" | "demand" | "checkout" (turn.ts:81)
  beforeHead,        \* "N1" | "N2" | "N3" (turn.ts:80)
  beforeN3,          \* "absent" | "pending" | "done"
  beforeDemandDone,  \* BOOLEAN

  \* --- Abstract server state ---
  serverHead,        \* "N1" | "N2" | "N3"
  serverN3,          \* "absent" | "pending" | "done"
  serverRunning,     \* BOOLEAN
  serverDemandDone,  \* BOOLEAN

  \* --- Model bounds ---
  actionsUsed,       \* 0..MaxActions
  dropsUsed          \* 0..MaxDrops

vars == <<
  logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
  error, lost, demanded, openStreams, composerWithdrawn,
  pendingCheckout, baseHead, targetHead, checkoutTarget,
  pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
  streamState, streamKind, streamAction, heard, asked,
  beforeHead, beforeN3, beforeDemandDone,
  serverHead, serverN3, serverRunning, serverDemandDone,
  actionsUsed, dropsUsed
>>

\* --- Derived signals (turn-state.ts:76-82) ---
Working ==
  openStreams > 0 \/ (draft /= "none" /\ error = "none") \/ stage /= "none"

LatestViewsReady ==
  ~Working \/ demanded /= "NONE" \/ (stage = "none" /\ draft = "none")

Quiescent ==
  streamState = "none" /\ reconnState = "idle" /\ ~waitingQueued /\ ~lost

\* --- Helper predicates (turn-landed.ts) ---
Grew == (logN3 /= "absent" /\ beforeN3 = "absent")

Answered ==
  CASE asked = "demand"   -> logDemandDone /= beforeDemandDone
    [] asked = "checkout" -> logHead /= beforeHead
    [] asked = "advance"  -> TRUE
    [] OTHER              -> TRUE

Init ==
  /\ logHead = "N1"
  /\ logN3 = "absent"
  /\ logDemandDone = FALSE
  /\ logOptimistic = FALSE
  /\ draft = "none"
  /\ stage = "none"
  /\ runNode = "NONE"
  /\ written = "NONE"
  /\ error = "none"
  /\ lost = FALSE
  /\ demanded = "NONE"
  /\ openStreams = 0
  /\ composerWithdrawn = FALSE
  /\ pendingCheckout = FALSE
  /\ baseHead = "N1"
  /\ targetHead = "N1"
  /\ checkoutTarget = "NONE"
  /\ pageActive = TRUE
  /\ waitingFlag = FALSE
  /\ waitingQueued = FALSE
  /\ reconnecting = FALSE
  /\ reconnState = "idle"
  /\ streamState = "none"
  /\ streamKind = "none"
  /\ streamAction = "none"
  /\ heard = FALSE
  /\ asked = "none"
  /\ beforeHead = "N1"
  /\ beforeN3 = "absent"
  /\ beforeDemandDone = FALSE
  /\ serverHead = "N1"
  /\ serverN3 = "absent"
  /\ serverRunning = FALSE
  /\ serverDemandDone = FALSE
  /\ actionsUsed = 0
  /\ dropsUsed = 0

\* ============================================================================
\* 1. Page visibility toggle (host.ts:138-155)
\* ============================================================================
PageGoBackground ==
  /\ pageActive = TRUE
  /\ pageActive' = FALSE
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, lost, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone,
       actionsUsed, dropsUsed
     >>

\* When page becomes active and a reconnect was queued in whenActive (turn.ts:98-100):
\* callback clears waiting and starts reconnect() (turn.ts:104-121).
PageBecomeActive ==
  /\ pageActive = FALSE
  /\ pageActive' = TRUE
  /\ IF waitingQueued
     THEN \* reconnect() runs: quiet(), closes streams, reconnecting=TRUE, lost=FALSE, await nodes()
       /\ waitingFlag' = FALSE
       /\ waitingQueued' = FALSE
       /\ reconnecting' = TRUE
       /\ reconnState' = "fetchingBeforeAttach"
       /\ lost' = FALSE
       /\ streamState' = "none"
       /\ streamKind' = "none"
       /\ streamAction' = "none"
       /\ heard' = FALSE
       /\ openStreams' = 0
     ELSE
       /\ UNCHANGED <<
            waitingFlag, waitingQueued, reconnecting, reconnState, lost,
            streamState, streamKind, streamAction, heard, openStreams
          >>
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, demanded, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone,
       actionsUsed, dropsUsed
     >>

\* ============================================================================
\* 2. Client-initiated actions (turn.ts: act, demand, checkout)
\* ============================================================================

\* turn.ts:336-346 act() -> start() -> go({ kind: "advance" })
StartAct ==
  /\ actionsUsed < MaxActions
  /\ ~Working
  /\ streamState = "none"
  /\ reconnState = "idle"
  /\ ~waitingQueued
  /\ serverN3 = "absent"
  /\ actionsUsed' = actionsUsed + 1
  /\ error' = "none"
  /\ draft' = "fresh"
  /\ composerWithdrawn' = FALSE
  /\ pendingCheckout' = FALSE
  /\ checkoutTarget' = "NONE"
  /\ waitingFlag' = FALSE
  /\ waitingQueued' = FALSE
  /\ reconnecting' = FALSE
  /\ beforeHead' = logHead
  /\ beforeN3' = logN3
  /\ beforeDemandDone' = logDemandDone
  /\ asked' = "advance"
  /\ demanded' = "NONE"
  /\ runNode' = "NONE"
  /\ streamState' = "connecting"
  /\ streamKind' = "send"
  /\ streamAction' = "advance"
  /\ heard' = FALSE
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, stage, written, lost,
       openStreams, baseHead, targetHead, pageActive, reconnState,
       serverHead, serverN3, serverRunning, serverDemandDone, dropsUsed
     >>

\* turn.ts:392 demand() -> dispatch({ kind: "runStage", node: N1, stage: "theater" }) -> go()
StartDemand ==
  /\ actionsUsed < MaxActions
  /\ ~Working
  /\ streamState = "none"
  /\ reconnState = "idle"
  /\ ~waitingQueued
  /\ ~serverDemandDone
  /\ actionsUsed' = actionsUsed + 1
  /\ error' = "none"
  /\ pendingCheckout' = FALSE
  /\ checkoutTarget' = "NONE"
  /\ waitingFlag' = FALSE
  /\ waitingQueued' = FALSE
  /\ reconnecting' = FALSE
  /\ beforeHead' = logHead
  /\ beforeN3' = logN3
  /\ beforeDemandDone' = logDemandDone
  /\ asked' = "demand"
  /\ demanded' = "N1"
  /\ runNode' = "N1"
  /\ streamState' = "connecting"
  /\ streamKind' = "send"
  /\ streamAction' = "demand"
  /\ heard' = FALSE
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, written, lost,
       openStreams, composerWithdrawn, baseHead, targetHead, pageActive, reconnState,
       serverHead, serverN3, serverRunning, serverDemandDone, dropsUsed
     >>

\* turn.ts:196-234 checkout(N2) with optimistic head update (from N1 -> N2)
StartCheckout ==
  /\ actionsUsed < MaxActions
  /\ ~Working
  /\ streamState = "none"
  /\ reconnState = "idle"
  /\ ~waitingQueued
  /\ logHead = "N1"
  /\ actionsUsed' = actionsUsed + 1
  \* dismiss failed ghost if draft && error (turn.ts:206); go() sets demanded = null (turn.ts:154)
  /\ IF draft /= "none" /\ error /= "none"
     THEN draft' = "none"
     ELSE UNCHANGED draft
  /\ demanded' = "NONE"
  /\ error' = "none"
  /\ baseHead' = IF pendingCheckout THEN baseHead ELSE logHead
  /\ targetHead' = "N2"
  /\ checkoutTarget' = "N2"
  /\ logHead' = "N2"
  /\ logOptimistic' = TRUE
  /\ pendingCheckout' = TRUE
  /\ waitingFlag' = FALSE
  /\ waitingQueued' = FALSE
  /\ reconnecting' = FALSE
  /\ beforeHead' = logHead   \* prev before optimistic update (turn.ts:199,213)
  /\ beforeN3' = logN3
  /\ beforeDemandDone' = logDemandDone
  /\ asked' = "checkout"
  /\ runNode' = "NONE"
  /\ streamState' = "connecting"
  /\ streamKind' = "send"
  /\ streamAction' = "checkout"
  /\ heard' = FALSE
  /\ UNCHANGED <<
       logN3, logDemandDone, stage, written, lost, openStreams, composerWithdrawn,
       pageActive, reconnState,
       serverHead, serverN3, serverRunning, serverDemandDone, dropsUsed
     >>

\* ============================================================================
\* 3. Stream open, refusal, events, normal close (wire.ts:728-778, story-events.ts:50-148)
\* ============================================================================

\* Response 200 OK opens SSE stream -> openStreams += 1 (wire.ts:753-755)
\* Note: GET /turn (attach) returns 200 only when a turn is running on the server (else 204 -> AttachIdle).
StreamOpen ==
  /\ streamState = "connecting"
  /\ streamKind = "attach" => serverRunning
  /\ streamState' = "open"
  /\ openStreams' = 1
  /\ IF streamKind = "send" /\ streamAction \in {"advance", "demand"}
     THEN serverRunning' = TRUE
     ELSE UNCHANGED serverRunning
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, lost, demanded, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverDemandDone, actionsUsed, dropsUsed
     >>

\* Server refuses send with 409 stale-revision (wire.ts:768-773, turn.ts:171-178)
\* NOTE: wire.ts:771 skips emit({ kind: "error" }) when code === "stale-revision"!
\* turn.ts:174-177 calls clear() (which does NOT clear pendingCheckout or revert optimistic log!).
StreamRefuseStaleRevision ==
  /\ streamState = "connecting"
  /\ streamKind = "send"
  /\ streamAction = "checkout"
  /\ streamState' = "none"
  /\ streamKind' = "none"
  /\ streamAction' = "none"
  /\ heard' = FALSE
  /\ asked' = "none"
  \* clear() (story-events.ts:170-173): clears written, stage, runNode, demanded, draft, lost
  /\ written' = "NONE"
  /\ stage' = "none"
  /\ runNode' = "NONE"
  /\ demanded' = "NONE"
  /\ draft' = "none"
  /\ lost' = FALSE
  /\ IF FixStaleCheckout
     THEN /\ pendingCheckout' = FALSE
          /\ logOptimistic' = FALSE
          /\ logHead' = IF pendingCheckout /\ logHead = targetHead THEN baseHead ELSE logHead
          /\ checkoutTarget' = "NONE"
     ELSE UNCHANGED <<pendingCheckout, logOptimistic, logHead, checkoutTarget>>
  /\ UNCHANGED <<
       logN3, logDemandDone, error, openStreams, composerWithdrawn,
       baseHead, targetHead,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone,
       actionsUsed, dropsUsed
     >>

\* Server emits `stage` event on open stream (story-events.ts:88-102)
EventStage ==
  /\ streamState = "open"
  /\ streamKind = "attach" => heard
  /\ streamAction \in {"advance", "demand"}
  /\ stage = "none"
  /\ heard' = TRUE
  /\ stage' = IF streamAction = "advance" THEN "narrate" ELSE "record"
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, runNode, written,
       error, lost, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone,
       actionsUsed, dropsUsed
     >>

\* Server emits `attach` event on attach stream (story-events.ts:74-87)
EventAttach ==
  /\ streamState = "open"
  /\ streamKind = "attach"
  /\ ~heard
  /\ serverRunning
  /\ heard' = TRUE
  /\ stage' = IF asked = "demand" THEN "record" ELSE "narrate"
  /\ IF asked = "advance"
     THEN /\ draft' = "attached"
          /\ runNode' = IF serverN3 /= "absent" THEN "N3" ELSE "NONE"
          /\ written' = IF serverN3 = "pending" /\ logN3 = "pending" THEN "N3" ELSE "NONE"
     ELSE /\ draft' = "none"
          /\ runNode' = "N1"
          /\ written' = "NONE"
  /\ IF FixReconnectingAttach
     THEN /\ reconnecting' = FALSE
          /\ pendingCheckout' = FALSE
     ELSE UNCHANGED <<reconnecting, pendingCheckout>>
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic,
       error, lost, demanded, openStreams, composerWithdrawn,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnState,
       streamState, streamKind, streamAction, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone,
       actionsUsed, dropsUsed
     >>

\* Server writes pending node N3 and emits `change` (story-events.ts:118-132)
EventChangePending ==
  /\ streamState = "open"
  /\ streamKind = "attach" => heard
  /\ streamAction = "advance"
  /\ serverN3 = "absent"
  /\ heard' = TRUE
  /\ serverN3' = "pending"
  /\ serverHead' = "N3"
  /\ logN3' = "pending"
  /\ logHead' = "N3"
  /\ logOptimistic' = FALSE
  /\ written' = "N3"
  /\ runNode' = "N3"
  \* unsubLog clears pendingCheckout if !reconnecting (turn.ts:227-229)
  /\ IF ~reconnecting THEN pendingCheckout' = FALSE ELSE UNCHANGED pendingCheckout
  /\ UNCHANGED <<
       logDemandDone, draft, stage, error, lost, demanded, openStreams, composerWithdrawn,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* Server lands final node N3 (or demand result, or checkout head) and emits `change`
EventChangeLand ==
  /\ streamState = "open"
  /\ streamKind = "attach" => heard
  /\ \/ (streamAction = "advance" /\ serverN3 /= "done")
     \/ (streamAction = "demand" /\ ~serverDemandDone)
     \/ (streamAction = "checkout" /\ serverHead /= targetHead)
  /\ heard' = TRUE
  /\ IF streamAction = "advance"
     THEN /\ serverN3' = "done"
          /\ serverHead' = "N3"
          /\ logN3' = "done"
          /\ logHead' = "N3"
          /\ logOptimistic' = FALSE
          /\ written' = "NONE"
          /\ runNode' = "N3"
          /\ draft' = "none"
          /\ lost' = FALSE
          /\ error' = "none"
          /\ UNCHANGED <<logDemandDone, serverDemandDone>>
     ELSE IF streamAction = "demand"
     THEN /\ serverDemandDone' = TRUE
          /\ logDemandDone' = TRUE
          /\ logOptimistic' = FALSE
          /\ runNode' = "N1"
          /\ draft' = "none"
          /\ lost' = FALSE
          /\ error' = "none"
          /\ UNCHANGED <<serverN3, serverHead, logN3, logHead, written>>
     ELSE \* checkout
          /\ serverHead' = targetHead
          /\ logHead' = targetHead
          /\ logOptimistic' = FALSE
          /\ draft' = "none"
          /\ lost' = FALSE
          /\ error' = "none"
          /\ UNCHANGED <<serverN3, logN3, written, runNode, logDemandDone, serverDemandDone>>
  /\ IF ~reconnecting THEN pendingCheckout' = FALSE ELSE UNCHANGED pendingCheckout
  /\ UNCHANGED <<
       stage, demanded, openStreams, composerWithdrawn,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverRunning, actionsUsed, dropsUsed
     >>

\* Server emits `error` event and closes stream (story-events.ts:133-147, wire.ts:713-715,746-749)
\* Note: if pendingCheckout is active, unsubErr (turn.ts:217-226) fires synchronously and reverts log & clears error!
EventErrorAndClose ==
  /\ streamState = "open"
  /\ streamState' = "none"
  /\ streamKind' = "none"
  /\ streamAction' = "none"
  /\ openStreams' = 0
  /\ heard' = FALSE
  /\ serverRunning' = FALSE
  /\ stage' = "none"
  /\ runNode' = "NONE"
  /\ IF pendingCheckout
     THEN \* unsubErr fires (turn.ts:217-226)
       /\ pendingCheckout' = FALSE
       /\ logHead' = IF logHead = targetHead THEN baseHead ELSE logHead
       /\ logOptimistic' = FALSE
       /\ error' = "none"
       /\ UNCHANGED composerWithdrawn
     ELSE
       /\ error' = "err"
       /\ composerWithdrawn' = IF draft = "fresh" THEN TRUE ELSE composerWithdrawn
       /\ UNCHANGED <<pendingCheckout, logHead, logOptimistic>>
  /\ UNCHANGED <<
       logN3, logDemandDone, draft, written, lost, demanded,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverDemandDone, actionsUsed, dropsUsed
     >>

\* Clean end of SSE stream -> openStreams -= 1, emit streamEnd (wire.ts:713-716, story-events.ts:51-64)
\* Note: runtime perform.ts:247 (`once(() => now().moveHead(...))`) always emits a `change` event
\* before ending a successful checkout stream.
StreamEndClean ==
  /\ streamState = "open"
  /\ streamAction = "checkout" => (serverHead = targetHead /\ ~logOptimistic)
  /\ streamState' = "none"
  /\ streamKind' = "none"
  /\ streamAction' = "none"
  /\ openStreams' = 0
  /\ heard' = FALSE
  /\ serverRunning' = FALSE
  /\ IF BreakStreamEnd
     THEN UNCHANGED stage
     ELSE stage' = "none"
  /\ runNode' = "NONE"
  /\ IF error = "none"
     THEN /\ demanded' = "NONE"
          /\ IF draft /= "none"
             THEN /\ composerWithdrawn' = IF draft = "fresh" THEN TRUE ELSE composerWithdrawn
                  /\ draft' = "none"
                  /\ lost' = FALSE
             ELSE UNCHANGED <<composerWithdrawn, draft, lost>>
     ELSE UNCHANGED <<demanded, composerWithdrawn, draft, lost>>
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, written, error,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverDemandDone, actionsUsed, dropsUsed
     >>

\* ============================================================================
\* 4. Transport failure / stream drop & reconnect (wire.ts:760,767; turn.ts:94-141)
\* ============================================================================

\* Stream breaks mid-flight (network drop / backgrounding).
\* In wire.ts:760/767: ends.lost(heard) runs, then finally closed() decrements openStreams.
\* For send: ends.lost is cut().
\* For attach: ends.lost is (heard ? cut() : failed()).
StreamDrop ==
  /\ dropsUsed < MaxDrops
  /\ streamState \in {"connecting", "open"}
  /\ dropsUsed' = dropsUsed + 1
  /\ IF streamKind = "attach" /\ ~heard
     THEN \* failed() (turn.ts:112-117)
       /\ streamState' = "none"
       /\ streamKind' = "none"
       /\ streamAction' = "none"
       /\ openStreams' = 0
       /\ heard' = FALSE
       /\ reconnecting' = FALSE
       /\ IF draft /= "none"
          THEN /\ lost' = TRUE
               /\ UNCHANGED <<error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
          ELSE IF pendingCheckout
          THEN /\ pendingCheckout' = FALSE
               /\ logHead' = IF logHead = targetHead THEN baseHead ELSE logHead
               /\ logOptimistic' = FALSE
               /\ error' = "none"
               /\ stage' = "none"
               /\ runNode' = "NONE"
               /\ UNCHANGED <<lost, composerWithdrawn>>
          ELSE /\ error' = "err"
               /\ stage' = "none"
               /\ runNode' = "NONE"
               /\ UNCHANGED <<lost, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
       /\ UNCHANGED <<waitingFlag, waitingQueued, reconnState>>
     ELSE \* cut() (turn.ts:94-101)
       /\ streamState' = "none"
       /\ streamKind' = "none"
       /\ streamAction' = "none"
       /\ openStreams' = 0
       /\ heard' = FALSE
       /\ IF waitingFlag
          THEN \* BUG TRIGGER: `if (waiting) return` returns without reconnecting!
            UNCHANGED <<
              waitingFlag, waitingQueued, reconnecting, reconnState, lost,
              error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn
            >>
          ELSE IF pageActive
          THEN \* whenActive(cb) invokes cb() SYNCHRONOUSLY -> reconnect() runs up to await nodes(),
               \* and THEN `waiting = () => {}` executes if ~FixWhenActiveOrder!
            /\ waitingFlag' = IF FixWhenActiveOrder THEN FALSE ELSE TRUE
            /\ waitingQueued' = FALSE
            /\ reconnecting' = TRUE
            /\ reconnState' = "fetchingBeforeAttach"
            /\ lost' = FALSE
            /\ UNCHANGED <<error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
          ELSE \* page is in background: whenActive queues cb
            /\ waitingFlag' = TRUE
            /\ waitingQueued' = TRUE
            /\ UNCHANGED <<reconnecting, reconnState, lost, error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
  /\ UNCHANGED <<
       logN3, logDemandDone, draft, written, demanded,
       baseHead, targetHead, checkoutTarget, pageActive,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed
     >>

\* Server finishes running turn in background while disconnected
ServerFinishBackground ==
  /\ serverRunning
  /\ streamState = "none"
  /\ serverRunning' = FALSE
  /\ IF asked = "advance" /\ serverN3 /= "done"
     THEN /\ serverN3' = "done" /\ serverHead' = "N3" /\ UNCHANGED serverDemandDone
     ELSE IF asked = "demand"
     THEN /\ serverDemandDone' = TRUE /\ UNCHANGED <<serverN3, serverHead>>
     ELSE UNCHANGED <<serverN3, serverHead, serverDemandDone>>
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, lost, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone, actionsUsed, dropsUsed
     >>

\* reconnect(): await nodes() succeeds -> starts attach() (turn.ts:120-140)
ReconnectNodesOk ==
  /\ reconnState = "fetchingBeforeAttach"
  /\ reconnState' = "idle"
  /\ logHead' = serverHead
  /\ logN3' = serverN3
  /\ logDemandDone' = serverDemandDone
  /\ logOptimistic' = FALSE
  /\ streamState' = "connecting"
  /\ streamKind' = "attach"
  /\ streamAction' = asked
  /\ heard' = FALSE
  /\ UNCHANGED <<
       draft, stage, runNode, written, error, lost, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* reconnect(): await nodes() fails -> failed() (turn.ts:112-122)
ReconnectNodesFail ==
  /\ reconnState = "fetchingBeforeAttach"
  /\ reconnState' = "idle"
  /\ reconnecting' = FALSE
  /\ IF draft /= "none"
     THEN /\ lost' = TRUE
          /\ UNCHANGED <<error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
     ELSE IF pendingCheckout
     THEN /\ pendingCheckout' = FALSE
          /\ logHead' = IF logHead = targetHead THEN baseHead ELSE logHead
          /\ logOptimistic' = FALSE
          /\ error' = "none"
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ UNCHANGED <<lost, composerWithdrawn>>
     ELSE /\ error' = "err"
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ UNCHANGED <<lost, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
  /\ UNCHANGED <<
       logN3, logDemandDone, draft, written, demanded, openStreams,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued,
       streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* attach() gets 204 (idle) -> over() starts await nodes() (wire.ts:733-736, turn.ts:124-140)
AttachIdle ==
  /\ streamState = "connecting"
  /\ streamKind = "attach"
  /\ ~serverRunning
  /\ streamState' = "none"
  /\ streamKind' = "none"
  /\ streamAction' = "none"
  /\ heard' = FALSE
  /\ reconnState' = "fetchingOver"
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, lost, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting,
       asked, beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* over(): await nodes() succeeds -> settle or unfinished error (turn.ts:125-138)
ReconnectOverOk ==
  /\ reconnState = "fetchingOver"
  /\ reconnState' = "idle"
  /\ reconnecting' = FALSE
  /\ logHead' = serverHead
  /\ logN3' = serverN3
  /\ logDemandDone' = serverDemandDone
  /\ logOptimistic' = FALSE
  /\ asked' = "none"
  /\ LET grewNow == (serverN3 /= "absent" /\ beforeN3 = "absent")
         ansNow  == IF asked = "demand" THEN (serverDemandDone /= beforeDemandDone)
                    ELSE IF asked = "checkout" THEN (serverHead /= beforeHead)
                    ELSE TRUE
         ok      == IF draft /= "none" THEN grewNow ELSE (asked = "none" \/ ansNow)
     IN IF ok
        THEN \* clearCheckout(); settle(!!d); running(null)
          /\ pendingCheckout' = FALSE
          /\ written' = "NONE"
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ demanded' = "NONE"
          /\ draft' = "none"
          /\ lost' = FALSE
          /\ error' = "none"
          /\ UNCHANGED composerWithdrawn
        ELSE \* apply({ kind: "error", code: "unfinished" })
          /\ IF pendingCheckout
             THEN /\ pendingCheckout' = FALSE
                  /\ error' = "none"
                  /\ UNCHANGED composerWithdrawn
             ELSE /\ error' = "err"
                  /\ composerWithdrawn' = IF draft = "fresh" THEN TRUE ELSE composerWithdrawn
                  /\ UNCHANGED pendingCheckout
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ UNCHANGED <<written, demanded, draft, lost>>
  /\ UNCHANGED <<
       openStreams, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued,
       streamState, streamKind, streamAction, heard,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* over(): await nodes() fails -> failed() (turn.ts:125-128)
ReconnectOverFail ==
  /\ reconnState = "fetchingOver"
  /\ reconnState' = "idle"
  /\ reconnecting' = FALSE
  /\ IF draft /= "none"
     THEN /\ lost' = TRUE
          /\ UNCHANGED <<error, stage, runNode, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
     ELSE IF pendingCheckout
     THEN /\ pendingCheckout' = FALSE
          /\ logHead' = IF logHead = targetHead THEN baseHead ELSE logHead
          /\ logOptimistic' = FALSE
          /\ error' = "none"
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ UNCHANGED <<lost, composerWithdrawn>>
     ELSE /\ error' = "err"
          /\ stage' = "none"
          /\ runNode' = "NONE"
          /\ UNCHANGED <<lost, pendingCheckout, logHead, logOptimistic, composerWithdrawn>>
  /\ UNCHANGED <<
       logN3, logDemandDone, draft, written, demanded, openStreams,
       baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued,
       streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* User clicks Retry when lost = TRUE -> calls reconnect() (turn.ts:448)
UserRetryLost ==
  /\ lost = TRUE
  /\ streamState = "none"
  /\ reconnState = "idle"
  /\ waitingFlag' = FALSE
  /\ waitingQueued' = FALSE
  /\ reconnecting' = TRUE
  /\ reconnState' = "fetchingBeforeAttach"
  /\ lost' = FALSE
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, draft, stage, runNode, written,
       error, demanded, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* User dismisses failed turn ghost (story-events.ts:179-186)
UserDismiss ==
  /\ error = "err"
  /\ streamState = "none"
  /\ reconnState = "idle"
  /\ demanded' = "NONE"
  /\ draft' = "none"
  /\ error' = "none"
  /\ UNCHANGED <<
       logHead, logN3, logDemandDone, logOptimistic, stage, runNode, written,
       lost, openStreams, composerWithdrawn,
       pendingCheckout, baseHead, targetHead, checkoutTarget,
       pageActive, waitingFlag, waitingQueued, reconnecting, reconnState,
       streamState, streamKind, streamAction, heard, asked,
       beforeHead, beforeN3, beforeDemandDone,
       serverHead, serverN3, serverRunning, serverDemandDone, actionsUsed, dropsUsed
     >>

\* ============================================================================
\* Next & Spec
\* ============================================================================
Next ==
  \/ PageGoBackground
  \/ PageBecomeActive
  \/ StartAct
  \/ StartDemand
  \/ StartCheckout
  \/ StreamOpen
  \/ StreamRefuseStaleRevision
  \/ EventStage
  \/ EventAttach
  \/ EventChangePending
  \/ EventChangeLand
  \/ EventErrorAndClose
  \/ StreamEndClean
  \/ StreamDrop
  \/ ServerFinishBackground
  \/ ReconnectNodesOk
  \/ ReconnectNodesFail
  \/ AttachIdle
  \/ ReconnectOverOk
  \/ ReconnectOverFail
  \/ UserRetryLost
  \/ UserDismiss

Spec == Init /\ [][Next]_vars

\* ============================================================================
\* Invariants
\* ============================================================================
TypeOK ==
  /\ logHead \in Nodes
  /\ logN3 \in {"absent", "pending", "done"}
  /\ logDemandDone \in BOOLEAN
  /\ logOptimistic \in BOOLEAN
  /\ draft \in {"none", "fresh", "attached"}
  /\ stage \in {"none", "narrate", "record"}
  /\ runNode \in OptNodes
  /\ written \in {"NONE", "N3"}
  /\ error \in {"none", "err"}
  /\ lost \in BOOLEAN
  /\ demanded \in {"NONE", "N1"}
  /\ openStreams \in 0..1
  /\ composerWithdrawn \in BOOLEAN
  /\ pendingCheckout \in BOOLEAN
  /\ baseHead \in {"N1", "N2"}
  /\ targetHead \in {"N1", "N2"}
  /\ checkoutTarget \in {"NONE", "N1", "N2"}
  /\ pageActive \in BOOLEAN
  /\ waitingFlag \in BOOLEAN
  /\ waitingQueued \in BOOLEAN
  /\ reconnecting \in BOOLEAN
  /\ reconnState \in {"idle", "fetchingBeforeAttach", "fetchingOver"}
  /\ streamState \in {"none", "connecting", "open"}
  /\ streamKind \in {"none", "send", "attach"}
  /\ streamAction \in {"none", "advance", "demand", "checkout"}
  /\ heard \in BOOLEAN
  /\ asked \in {"none", "advance", "demand", "checkout"}
  /\ beforeHead \in Nodes
  /\ beforeN3 \in {"absent", "pending", "done"}
  /\ beforeDemandDone \in BOOLEAN
  /\ serverHead \in Nodes
  /\ serverN3 \in {"absent", "pending", "done"}
  /\ serverRunning \in BOOLEAN
  /\ serverDemandDone \in BOOLEAN
  /\ actionsUsed \in 0..MaxActions
  /\ dropsUsed \in 0..MaxDrops

\* Promise 1: Never permanently stuck in working=TRUE when quiescent (no open stream, no reconnect, not lost).
NoPermanentStuckWorking ==
  Quiescent => ~Working

\* Promise 2: Never leave optimistic checkout or pendingCheckout dangling when quiescent.
NoDanglingOptimisticCheckout ==
  Quiescent => (~logOptimistic /\ ~pendingCheckout)

\* Promise 3: openStreams matches whether a stream is actually open.
OpenStreamsConsistent ==
  openStreams = IF streamState = "open" THEN 1 ELSE 0

\* Promise 4: lost is a draft's alone (turn.ts:52).
NoLostWithoutDraft ==
  lost => draft /= "none"

\* Promise 5: latestViewsReady never glitches FALSE while a demand is active.
DemandViewsNeverGlitch ==
  demanded /= "NONE" => LatestViewsReady

\* Promise 6: When quiescent with no error, no stale stage/demanded/runNode remains.
CleanWhenQuiescentOk ==
  (Quiescent /\ error = "none") => (stage = "none" /\ demanded = "NONE" /\ runNode = "NONE")

=============================================================================
