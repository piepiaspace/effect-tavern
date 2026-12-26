---- MODULE PromptsTabAutosave ----
EXTENDS Naturals, Sequences

(*
  Model-checks PromptsTab (source="pack") draft preservation, debounced & immediate
  autosave, serialized putPack + unserialized refreshActiveCard, per-item MoveItem
  (ItemTransferActions), and props.pack sync effect.

  Run:
    timeout 60 everystate -workers 2 packages/client/spec/PromptsTabAutosave.tla
    timeout 60 everystate -workers 2 -config packages/client/spec/PromptsTabAutosaveBroken.cfg packages/client/spec/PromptsTabAutosave.tla
    timeout 60 everystate -workers 2 -config packages/client/spec/PromptsTabAutosaveMoveBroken.cfg packages/client/spec/PromptsTabAutosave.tla
    # or: vp run verify:spec

  Code mapping:
  - packages/client/src/prompts-tab.tsx :
      createEffect sync, flushSave, scheduleSave, updateItem, onEditorClosed, ItemTransferActions onMoved
  - packages/client/src/pack-transfer.tsx :
      ItemTransferActions transfer("move") (beforeTransfer -> pendingPackWrite -> transferPackItems -> onMoved)
  - packages/client/src/packs.tsx       : savePack (putPack then unserialized refreshActiveCard)
  - packages/client/src/wire.ts         : putPack (writes.pack.run FIFO + registry.set(packs))

  Bounds:
  - MaxEdits = 2 (content values 1..3, 0 = post-move pack), MaxWrites = 3.
  - Leaves out CheckpointReload (quiesced reload) and pack switching unmount.
*)

CONSTANTS
  MaxEdits,
  MaxWrites,
  DedupeAgainstLivePack, \* TRUE: current code (28bc099); FALSE: pre-fix bug (dedupes against lagging basePack)
  ResetOnMove            \* TRUE: onMoved invalidates in-flight refreshActiveCard; FALSE: pre-fix bug

VARIABLES
  items,
  basePack,
  storePack,
  lastUserEdit,
  moved,

  editing,
  saving,
  saveError,
  timerPending,

  version,
  confirmed,
  submittedVer,
  submittedVal,

  wireQ,
  postPut,
  syncPending

vars == <<
  items, basePack, storePack, lastUserEdit, moved,
  editing, saving, saveError, timerPending,
  version, confirmed, submittedVer, submittedVal,
  wireQ, postPut, syncPending
>>

DedupeBase ==
  IF submittedVer > 0 THEN submittedVal
  ELSE IF DedupeAgainstLivePack THEN storePack
  ELSE basePack

Init ==
  /\ items = 1
  /\ basePack = 1
  /\ storePack = 1
  /\ lastUserEdit = 1
  /\ moved = FALSE
  /\ editing = FALSE
  /\ saving = FALSE
  /\ saveError = FALSE
  /\ timerPending = FALSE
  /\ version = 0
  /\ confirmed = 0
  /\ submittedVer = 0
  /\ submittedVal = 0
  /\ wireQ = <<>>
  /\ postPut = {}
  /\ syncPending = FALSE

OpenModal ==
  /\ ~editing
  /\ ~moved
  /\ editing' = TRUE
  /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved,
                 saving, saveError, timerPending, version, confirmed, submittedVer, submittedVal,
                 wireQ, postPut, syncPending>>

UserEditInModal(nextVal) ==
  /\ editing
  /\ nextVal \in 1..(MaxEdits + 1)
  /\ nextVal /= items
  /\ items' = nextVal
  /\ lastUserEdit' = nextVal
  /\ timerPending' = TRUE
  /\ UNCHANGED <<basePack, storePack, moved, editing, saving, saveError,
                 version, confirmed, submittedVer, submittedVal, wireQ, postPut, syncPending>>

UserEditOutsideImmediate(nextVal) ==
  /\ ~editing
  /\ ~moved
  /\ nextVal \in 1..(MaxEdits + 1)
  /\ nextVal /= items
  /\ version < MaxWrites
  /\ items' = nextVal
  /\ lastUserEdit' = nextVal
  /\ timerPending' = FALSE
  /\ IF nextVal = DedupeBase THEN
       /\ saveError' = FALSE
       /\ syncPending' = (saveError \/ syncPending)
       /\ UNCHANGED <<basePack, storePack, moved, editing, saving, version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       LET nextVer == version + 1
       IN /\ version' = nextVer
          /\ submittedVer' = nextVer
          /\ submittedVal' = nextVal
          /\ saving' = TRUE
          /\ saveError' = FALSE
          /\ wireQ' = Append(wireQ, [ver |-> nextVer, val |-> nextVal])
          /\ UNCHANGED <<basePack, storePack, moved, editing, confirmed, postPut, syncPending>>

FlushSave ==
  /\ version < MaxWrites
  /\ (timerPending \/ saveError)
  /\ IF items = DedupeBase THEN
       /\ timerPending' = FALSE
       /\ saveError' = FALSE
       /\ syncPending' = (saveError \/ syncPending)
       /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, saving,
                      version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       LET nextVer == version + 1
       IN /\ timerPending' = FALSE
          /\ version' = nextVer
          /\ submittedVer' = nextVer
          /\ submittedVal' = items
          /\ saving' = TRUE
          /\ saveError' = FALSE
          /\ wireQ' = Append(wireQ, [ver |-> nextVer, val |-> items])
          /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, confirmed, postPut, syncPending>>

CloseModal ==
  /\ editing
  /\ version < MaxWrites
  /\ editing' = FALSE
  /\ timerPending' = FALSE
  /\ IF items = DedupeBase THEN
       /\ saveError' = FALSE
       /\ syncPending' = TRUE
       /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, saving,
                      version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       LET nextVer == version + 1
       IN /\ version' = nextVer
          /\ submittedVer' = nextVer
          /\ submittedVal' = items
          /\ saving' = TRUE
          /\ saveError' = FALSE
          /\ wireQ' = Append(wireQ, [ver |-> nextVer, val |-> items])
          /\ syncPending' = TRUE
          /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, confirmed, postPut>>

\* ItemTransferActions transfer("move"): runs after beforeTransfer (flushSave) + pendingPackWrite() drains wireQ.
\* Note: an earlier savePack's unserialized refreshActiveCard may still be in postPut when Move completes.
MoveItem ==
  /\ editing
  /\ ~moved
  /\ ~timerPending
  /\ ~saveError
  /\ Len(wireQ) = 0
  /\ items = storePack
  /\ moved' = TRUE
  /\ storePack' = 0
  /\ lastUserEdit' = 0
  /\ editing' = FALSE
  /\ timerPending' = FALSE
  /\ syncPending' = TRUE
  /\ IF ResetOnMove THEN
       /\ confirmed' = version
       /\ submittedVer' = 0
       /\ submittedVal' = 0
       /\ saving' = FALSE
       /\ saveError' = FALSE
       /\ UNCHANGED <<items, basePack, version, wireQ, postPut>>
     ELSE
       UNCHANGED <<items, basePack, saving, saveError, version, confirmed, submittedVer, submittedVal, wireQ, postPut>>

WirePutOk ==
  /\ Len(wireQ) > 0
  /\ LET w == wireQ[1]
     IN /\ storePack' = w.val
        /\ wireQ' = Tail(wireQ)
        /\ postPut' = postPut \cup {[ver |-> w.ver, val |-> w.val, ok |-> TRUE]}
        /\ syncPending' = TRUE
        /\ UNCHANGED <<items, basePack, lastUserEdit, moved, editing, saving, saveError, timerPending,
                       version, confirmed, submittedVer, submittedVal>>

WirePutErr ==
  /\ Len(wireQ) > 0
  /\ LET w == wireQ[1]
     IN /\ wireQ' = Tail(wireQ)
        /\ postPut' = postPut \cup {[ver |-> w.ver, val |-> w.val, ok |-> FALSE]}
        /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, saving, saveError, timerPending,
                       version, confirmed, submittedVer, submittedVal, syncPending>>

\* Models refreshActiveCard() failing after putPack already succeeded (savePack rejects without reverting storePack).
OnSaveSettle(w) ==
  /\ w \in postPut
  /\ postPut' = postPut \ {w}
  /\ LET isLatest == (submittedVer = w.ver)
     IN \/ /\ w.ok
           /\ LET newConfirmed == IF w.ver > confirmed THEN w.ver ELSE confirmed
                  newBase      == IF w.ver > confirmed THEN w.val ELSE basePack
              IN /\ confirmed' = newConfirmed
                 /\ basePack' = newBase
                 /\ submittedVer' = IF isLatest THEN 0 ELSE submittedVer
                 /\ submittedVal' = IF isLatest THEN 0 ELSE submittedVal
                 /\ saving' = IF isLatest THEN FALSE ELSE saving
                 /\ syncPending' = IF isLatest THEN TRUE ELSE syncPending
                 /\ UNCHANGED <<items, storePack, lastUserEdit, moved, editing, saveError, timerPending, version, wireQ>>
        \/ /\ submittedVer' = IF isLatest THEN 0 ELSE submittedVer
           /\ submittedVal' = IF isLatest THEN 0 ELSE submittedVal
           /\ saveError' = IF isLatest THEN TRUE ELSE saveError
           /\ saving' = IF isLatest THEN FALSE ELSE saving
           /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, timerPending, version, confirmed, wireQ, syncPending>>

ExternalPackTick ==
  /\ ~syncPending
  /\ syncPending' = TRUE
  /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, saving, saveError, timerPending,
                 version, confirmed, submittedVer, submittedVal, wireQ, postPut>>

SyncEffect ==
  /\ syncPending
  /\ syncPending' = FALSE
  /\ IF ~editing /\ ~saving /\ ~saveError THEN
       /\ basePack' = storePack
       /\ items' = storePack
       /\ UNCHANGED <<storePack, lastUserEdit, moved, editing, saving, saveError, timerPending,
                      version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       UNCHANGED <<items, basePack, storePack, lastUserEdit, moved, editing, saving, saveError, timerPending,
                   version, confirmed, submittedVer, submittedVal, wireQ, postPut>>

Next ==
  \/ OpenModal
  \/ \E v \in 1..(MaxEdits + 1) : UserEditInModal(v)
  \/ \E v \in 1..(MaxEdits + 1) : UserEditOutsideImmediate(v)
  \/ FlushSave
  \/ CloseModal
  \/ MoveItem
  \/ WirePutOk
  \/ WirePutErr
  \/ \E w \in postPut : OnSaveSettle(w)
  \/ ExternalPackTick
  \/ SyncEffect

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ items \in 0..(MaxEdits + 1)
  /\ basePack \in 0..(MaxEdits + 1)
  /\ storePack \in 0..(MaxEdits + 1)
  /\ lastUserEdit \in 0..(MaxEdits + 1)
  /\ moved \in BOOLEAN
  /\ editing \in BOOLEAN
  /\ saving \in BOOLEAN
  /\ saveError \in BOOLEAN
  /\ timerPending \in BOOLEAN

NoSilentDraftLoss ==
  ~moved => (items = lastUserEdit)

NoFalseCleanOnUnsavedDraft ==
  (~saving /\ ~timerPending /\ ~saveError /\ ~syncPending /\ Len(wireQ) = 0 /\ postPut = {}) => (items = storePack)

NoMovedItemResurrection ==
  moved => (storePack = 0)

NoStaleAfterMove ==
  (moved /\ ~saving /\ ~editing /\ ~syncPending /\ Len(wireQ) = 0 /\ postPut = {}) => (items = 0 /\ ~saveError)

====
