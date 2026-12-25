---- MODULE WorkshopCompanionMerge ----
EXTENDS Naturals

(*
  Model-checks Workshop + Agent Companion editing, 800ms debounced autosave,
  in-flight PUT /cards/:id/whole, flush-before-send in Companion composer,
  and openDraft / applyDraft reloading the card back onto the workshop desk.

  Run (strictly bounded workers and timeout):
    timeout 60 everystate -workers 2 packages/client/spec/WorkshopCompanionMerge.tla
    timeout 60 everystate -workers 2 -config packages/client/spec/WorkshopCompanionMergeBroken.cfg packages/client/spec/WorkshopCompanionMerge.tla

  Code mapping:
  - packages/client/src/card-desk.ts       : desk (write, 800ms timer, save, flush)
  - packages/client/src/workshop.tsx       : ManuscriptPage (install, reloading, lock)
  - packages/client/src/chat-box.ts        : sendBox (flushDesk before send); chat-state.ts sendLine for a line that waited
  - packages/client/src/chat-surfaces.tsx  : openDraft (flushDesk -> readDraft -> ask -> withDeskLock(applyDraft -> editCard))
  - packages/client/src/workshop-desk.ts   : workshopDesk (flush, lock)
  - packages/client/src/wire.ts            : saveCard (PUT /cards/:id/whole via writes.card), wholeCard (awaits writes.card.settle)

  Bounds:
  - MaxEdits = 2 (author edit values 1..2, initial 0, draft value = MaxEdits + 1 = 3).
  - LockOnApply = TRUE  : fixed code (withDeskLock locks desk, re-flushes before applyDraft, stays locked through wholeCard install).
  - LockOnApply = FALSE : pre-fix code (openDraft flushes only before readDraft; desk stays editable during readDraft/applyDraft/reload).
*)

CONSTANTS
  MaxEdits,
  LockOnApply

DraftVal == MaxEdits + 1
MaxRev == MaxEdits + 1

VARIABLES
  \* Workshop desk state
  manuscript,
  shelf,
  deskRev,
  timerPending,
  putInFlight,
  putVal,
  putRev,
  saveFailed,
  deskLocked,

  \* Authoritative server card state
  serverVal,
  serverRev,

  \* Companion flush-before-send state
  sendState,

  \* Agent draft & openDraft/applyDraft/reload state
  draftState,
  draftBaseRev,
  draftBaseVal,
  reloadPending,
  reloadVal,
  reloadRev,

  \* Specification history variables for NoUnconflictedEditLost
  nextEdit,
  lastUserEdit,
  userEditSinceDraftBase,
  editedAfterApplied

vars == <<
  manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
  serverVal, serverRev,
  sendState,
  draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
  nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied
>>

Init ==
  /\ manuscript = 0
  /\ shelf = 0
  /\ deskRev = 0
  /\ timerPending = FALSE
  /\ putInFlight = FALSE
  /\ putVal = 0
  /\ putRev = 0
  /\ saveFailed = FALSE
  /\ deskLocked = FALSE
  /\ serverVal = 0
  /\ serverRev = 0
  /\ sendState = "idle"
  /\ draftState = "none"
  /\ draftBaseRev = 0
  /\ draftBaseVal = 0
  /\ reloadPending = FALSE
  /\ reloadVal = 0
  /\ reloadRev = 0
  /\ nextEdit = 1
  /\ lastUserEdit = 0
  /\ userEditSinceDraftBase = FALSE
  /\ editedAfterApplied = FALSE

\* Author types an edit in the workshop (blocked when desk is locked / inert / reloading).
UserEdit ==
  /\ ~deskLocked
  /\ nextEdit <= MaxEdits
  /\ manuscript' = nextEdit
  /\ lastUserEdit' = nextEdit
  /\ nextEdit' = nextEdit + 1
  /\ timerPending' = TRUE
  /\ userEditSinceDraftBase' =
       IF draftState \in {"ready", "reading", "confirming", "applying", "reloading"}
       THEN TRUE ELSE userEditSinceDraftBase
  /\ editedAfterApplied' =
       IF draftState = "applied" THEN TRUE ELSE editedAfterApplied
  /\ UNCHANGED <<shelf, deskRev, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev>>

\* 800ms debounce timer fires and starts PUT /cards/:id/whole (if no PUT is already running).
DebounceFire ==
  /\ timerPending
  /\ ~putInFlight
  /\ timerPending' = FALSE
  /\ IF manuscript = shelf THEN
       /\ saveFailed' = FALSE
       /\ UNCHANGED <<manuscript, shelf, deskRev, putInFlight, putVal, putRev, deskLocked,
                      serverVal, serverRev, sendState,
                      draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>
     ELSE
       /\ putInFlight' = TRUE
       /\ putVal' = manuscript
       /\ putRev' = deskRev
       /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                      serverVal, serverRev, sendState,
                      draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* In-flight PUT settles on server (CAS on rev: succeeds iff putRev = serverRev).
PutSettle ==
  /\ putInFlight
  /\ putInFlight' = FALSE
  /\ putVal' = 0
  /\ putRev' = 0
  /\ IF putRev = serverRev THEN
       /\ serverVal' = putVal
       /\ serverRev' = serverRev + 1
       /\ shelf' = putVal
       /\ deskRev' = serverRev + 1
       /\ saveFailed' = FALSE
       /\ UNCHANGED <<manuscript, timerPending, deskLocked, sendState,
                      draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>
     ELSE
       /\ saveFailed' = TRUE
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, deskLocked,
                      serverVal, serverRev, sendState,
                      draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Transient PUT failure (network or validation refusal): server unchanged, desk marked failed.
PutFail ==
  /\ putInFlight
  /\ putInFlight' = FALSE
  /\ putVal' = 0
  /\ putRev' = 0
  /\ saveFailed' = TRUE
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Author retries failed save (e.g. diagnostics Retry button -> desk.save()).
RetryFailedSave ==
  /\ saveFailed
  /\ ~putInFlight
  /\ ~deskLocked
  /\ manuscript /= shelf
  /\ timerPending' = FALSE
  /\ putInFlight' = TRUE
  /\ putVal' = manuscript
  /\ putRev' = deskRev
  /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Companion sendBox starts flushDesk() before sending message to Agent.
CompanionStartSend ==
  /\ sendState = "idle"
  /\ draftState = "none"
  /\ sendState' = "flushing"
  /\ IF ~putInFlight /\ manuscript /= shelf THEN
       /\ timerPending' = FALSE
       /\ putInFlight' = TRUE
       /\ putVal' = manuscript
       /\ putRev' = deskRev
     ELSE IF ~putInFlight THEN
       /\ timerPending' = FALSE
       /\ UNCHANGED <<putInFlight, putVal, putRev>>
     ELSE
       UNCHANGED <<timerPending, putInFlight, putVal, putRev>>
  /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                 serverVal, serverRev,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* desk.flush() do..while loop: if author edited while previous PUT was in flight, flush again.
CompanionFlushLoop ==
  /\ sendState = "flushing"
  /\ ~putInFlight
  /\ ~saveFailed
  /\ manuscript /= shelf
  /\ timerPending' = FALSE
  /\ putInFlight' = TRUE
  /\ putVal' = manuscript
  /\ putRev' = deskRev
  /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* desk.flush() finished clean: Companion sends message and Agent reads shelf -> produces draft at serverRev.
CompanionSendAndDraft ==
  /\ sendState = "flushing"
  /\ ~putInFlight
  /\ ~saveFailed
  /\ manuscript = shelf
  /\ sendState' = "sent"
  /\ draftState' = "ready"
  /\ draftBaseRev' = serverRev
  /\ draftBaseVal' = serverVal
  /\ userEditSinceDraftBase' = FALSE
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, editedAfterApplied>>

\* desk.flush() failed: Companion aborts send without messaging Agent.
CompanionFlushAbort ==
  /\ sendState = "flushing"
  /\ ~putInFlight
  /\ saveFailed
  /\ sendState' = "idle"
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* openDraft step 1: initial flushDesk() flushes dirty edits before readDraft(id).
OpenDraftFlush ==
  /\ draftState = "ready"
  /\ ~putInFlight
  /\ ~saveFailed
  /\ manuscript /= shelf
  /\ timerPending' = FALSE
  /\ putInFlight' = TRUE
  /\ putVal' = manuscript
  /\ putRev' = deskRev
  /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

OpenDraftReadStart ==
  /\ draftState = "ready"
  /\ ~putInFlight
  /\ ~saveFailed
  /\ manuscript = shelf
  /\ timerPending' = FALSE
  /\ draftState' = "reading"
  /\ UNCHANGED <<manuscript, shelf, deskRev, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* readDraft(id) returns: stale if serverRev /= draftBaseRev, else opens confirm dialog.
OpenDraftReadDone ==
  /\ draftState = "reading"
  /\ IF serverRev /= draftBaseRev THEN
       /\ draftState' = "conflict"
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                      serverVal, serverRev, sendState,
                      draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>
     ELSE
       /\ draftState' = "confirming"
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                      serverVal, serverRev, sendState,
                      draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* User cancels the openDraft confirm dialog -> returns to ready without modifying server or desk.
ConfirmCancel ==
  /\ draftState = "confirming"
  /\ draftState' = "ready"
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* User clicks Confirm in openDraft dialog:
\* - Fixed (LockOnApply = TRUE): locks desk immediately and flushes any edit made during readDraft before applyDraft.
\* - Broken (LockOnApply = FALSE): skips lock and skips re-flush, calling applyDraft directly!
ConfirmStartApply ==
  /\ draftState = "confirming"
  /\ IF LockOnApply THEN
       /\ deskLocked' = TRUE
       /\ draftState' = "applying"
       /\ IF ~putInFlight /\ manuscript /= shelf THEN
            /\ timerPending' = FALSE
            /\ putInFlight' = TRUE
            /\ putVal' = manuscript
            /\ putRev' = deskRev
          ELSE IF ~putInFlight THEN
            /\ timerPending' = FALSE
            /\ UNCHANGED <<putInFlight, putVal, putRev>>
          ELSE
            UNCHANGED <<timerPending, putInFlight, putVal, putRev>>
       /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed,
                      serverVal, serverRev, sendState,
                      draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>
     ELSE
       /\ draftState' = "applying"
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                      serverVal, serverRev, sendState,
                      draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Fixed mode: desk.flush() loop inside withDeskLock if a PUT was already in flight and manuscript moved ahead.
ApplyFlushLoop ==
  /\ LockOnApply
  /\ draftState = "applying"
  /\ ~putInFlight
  /\ ~saveFailed
  /\ manuscript /= shelf
  /\ timerPending' = FALSE
  /\ putInFlight' = TRUE
  /\ putVal' = manuscript
  /\ putRev' = deskRev
  /\ UNCHANGED <<manuscript, shelf, deskRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Fixed mode: if flush inside withDeskLock failed, abort applyDraft and unlock desk.
ApplyFlushAbort ==
  /\ LockOnApply
  /\ draftState = "applying"
  /\ ~putInFlight
  /\ saveFailed
  /\ deskLocked' = FALSE
  /\ draftState' = "conflict"
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed,
                 serverVal, serverRev, sendState,
                 draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* Server executes POST /drafts/:id/open (CAS on draftBaseRev = serverRev).
\* In LockOnApply mode, only fires after the locked desk flush has settled clean.
ApplyDraftServer ==
  /\ draftState = "applying"
  /\ (LockOnApply => (~putInFlight /\ ~saveFailed /\ manuscript = shelf))
  /\ IF serverRev = draftBaseRev THEN
       /\ serverVal' = DraftVal
       /\ serverRev' = serverRev + 1
       /\ draftState' = "reloading"
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                      sendState, draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>
     ELSE
       /\ draftState' = "conflict"
       /\ deskLocked' = FALSE
       /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed,
                      serverVal, serverRev, sendState,
                      draftBaseRev, draftBaseVal, reloadPending, reloadVal, reloadRev,
                      nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* editCard triggers workshopVisits -> wholeCard(id) reads server snapshot.
\* In LockOnApply mode, desk stays locked (reloading = TRUE) and writes.card.settle() guarantees no PUT in flight.
ReloadFetch ==
  /\ draftState = "reloading"
  /\ ~reloadPending
  /\ (LockOnApply => ~putInFlight)
  /\ reloadPending' = TRUE
  /\ reloadVal' = serverVal
  /\ reloadRev' = serverRev
  /\ UNCHANGED <<manuscript, shelf, deskRev, timerPending, putInFlight, putVal, putRev, saveFailed, deskLocked,
                 serverVal, serverRev, sendState,
                 draftState, draftBaseRev, draftBaseVal,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

\* wholeCard(id) returns -> install(owner, whole) replaces desk and unlocks.
ReloadInstall ==
  /\ draftState = "reloading"
  /\ reloadPending
  /\ manuscript' = reloadVal
  /\ shelf' = reloadVal
  /\ deskRev' = reloadRev
  /\ timerPending' = FALSE
  /\ putInFlight' = FALSE
  /\ putVal' = 0
  /\ putRev' = 0
  /\ saveFailed' = FALSE
  /\ deskLocked' = FALSE
  /\ draftState' = "applied"
  /\ reloadPending' = FALSE
  /\ UNCHANGED <<serverVal, serverRev, sendState,
                 draftBaseRev, draftBaseVal, reloadVal, reloadRev,
                 nextEdit, lastUserEdit, userEditSinceDraftBase, editedAfterApplied>>

Next ==
  \/ UserEdit
  \/ DebounceFire
  \/ PutSettle
  \/ PutFail
  \/ RetryFailedSave
  \/ CompanionStartSend
  \/ CompanionFlushLoop
  \/ CompanionSendAndDraft
  \/ CompanionFlushAbort
  \/ OpenDraftFlush
  \/ OpenDraftReadStart
  \/ OpenDraftReadDone
  \/ ConfirmCancel
  \/ ConfirmStartApply
  \/ ApplyFlushLoop
  \/ ApplyFlushAbort
  \/ ApplyDraftServer
  \/ ReloadFetch
  \/ ReloadInstall

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ manuscript \in 0..DraftVal
  /\ shelf \in 0..DraftVal
  /\ deskRev \in 0..MaxRev
  /\ timerPending \in BOOLEAN
  /\ putInFlight \in BOOLEAN
  /\ putVal \in 0..DraftVal
  /\ putRev \in 0..MaxRev
  /\ saveFailed \in BOOLEAN
  /\ deskLocked \in BOOLEAN
  /\ serverVal \in 0..DraftVal
  /\ serverRev \in 0..MaxRev
  /\ sendState \in {"idle", "flushing", "sent"}
  /\ draftState \in {"none", "ready", "reading", "confirming", "applying", "reloading", "applied", "conflict"}
  /\ reloadPending \in BOOLEAN
  /\ nextEdit \in 1..(MaxEdits + 1)
  /\ lastUserEdit \in 0..MaxEdits
  /\ userEditSinceDraftBase \in BOOLEAN
  /\ editedAfterApplied \in BOOLEAN

\* Core safety invariant:
\* 1. An applyDraft that succeeds MUST NOT overwrite an author edit made after the draft's base revision.
\* 2. Before any draft is applied (and without save failure), the desk never drops the author's latest edit.
\* 3. After a draft is applied, the desk holds the draft (or any subsequent author edit on top of it).
\* 4. When quiescent (no debounce timer, no in-flight PUT, not mid-apply/reload, no save error),
\*    the shelf on the server matches the workshop manuscript.
NoUnconflictedEditLost ==
  /\ (draftState \in {"reloading", "applied"} => ~userEditSinceDraftBase)
  /\ (draftState \notin {"reloading", "applied"} /\ ~saveFailed => manuscript = lastUserEdit)
  /\ (draftState = "applied" /\ ~saveFailed =>
        manuscript = (IF editedAfterApplied THEN lastUserEdit ELSE DraftVal))
  /\ (~timerPending /\ ~putInFlight /\ ~saveFailed /\ draftState \notin {"applying", "reloading"} =>
        serverVal = manuscript)

\* Companion never sends a message while a prior workshop edit is still unsaved on the desk.
CompanionSeesFlushedEdit ==
  (sendState = "sent" /\ ~userEditSinceDraftBase /\ draftState = "ready") =>
    (draftBaseVal = lastUserEdit /\ serverVal = lastUserEdit)

====
