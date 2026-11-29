---- MODULE PromptsTabAutosave ----
EXTENDS Naturals, Sequences

(*
  Model-checks PromptsTab (source="pack") draft preservation, debounced & immediate
  autosave, serialized putPack + unserialized refreshActiveCard, and props.pack sync effect.

  Run:
    everystate -workers auto packages/client/spec/PromptsTabAutosave.tla
    everystate -workers auto -config packages/client/spec/PromptsTabAutosaveBroken.cfg packages/client/spec/PromptsTabAutosave.tla
    # or: vp run verify:spec

  Code mapping (confirmed against commit 2b7cdec):
  - packages/client/src/prompts-tab.tsx :
      createEffect sync (L125-L136), flushSave (L172-L224), scheduleSave (L226-L233),
      updateItem (L300-L307), onEditorClosed (L317-L335)
  - packages/client/src/packs.tsx       : savePack (L64-L67: putPack then unserialized refreshActiveCard)
  - packages/client/src/wire.ts         : putPack (L436-L440: writes.pack.run FIFO + registry.set(packs))

  Bounds:
  - MaxEdits = 2 (content values 1..3, arbitrary transitions incl. 1->2->1), MaxWrites = 3 (~5,812 distinct states).
  - Leaves out CheckpointReload (quiesced reload) and pack switching unmount.
*)

CONSTANTS
  MaxEdits,
  MaxWrites,
  DedupeAgainstLivePack \* TRUE: current code (28bc099); FALSE: pre-fix bug (dedupes against lagging basePack)

VARIABLES
  items,
  basePack,
  storePack,
  lastUserEdit,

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
  items, basePack, storePack, lastUserEdit,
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
  /\ editing' = TRUE
  /\ UNCHANGED <<items, basePack, storePack, lastUserEdit,
                 saving, saveError, timerPending, version, confirmed, submittedVer, submittedVal,
                 wireQ, postPut, syncPending>>

UserEditInModal(nextVal) ==
  /\ editing
  /\ nextVal \in 1..(MaxEdits + 1)
  /\ nextVal /= items
  /\ items' = nextVal
  /\ lastUserEdit' = nextVal
  /\ timerPending' = TRUE
  /\ UNCHANGED <<basePack, storePack, editing, saving, saveError,
                 version, confirmed, submittedVer, submittedVal, wireQ, postPut, syncPending>>

UserEditOutsideImmediate(nextVal) ==
  /\ ~editing
  /\ nextVal \in 1..(MaxEdits + 1)
  /\ nextVal /= items
  /\ version < MaxWrites
  /\ items' = nextVal
  /\ lastUserEdit' = nextVal
  /\ timerPending' = FALSE
  /\ IF nextVal = DedupeBase THEN
       /\ saveError' = FALSE
       /\ syncPending' = (saveError \/ syncPending)
       /\ UNCHANGED <<basePack, storePack, editing, saving, version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       LET nextVer == version + 1
       IN /\ version' = nextVer
          /\ submittedVer' = nextVer
          /\ submittedVal' = nextVal
          /\ saving' = TRUE
          /\ saveError' = FALSE
          /\ wireQ' = Append(wireQ, [ver |-> nextVer, val |-> nextVal])
          /\ UNCHANGED <<basePack, storePack, editing, confirmed, postPut, syncPending>>

FlushSave ==
  /\ version < MaxWrites
  /\ (timerPending \/ saveError)
  /\ IF items = DedupeBase THEN
       /\ timerPending' = FALSE
       /\ saveError' = FALSE
       /\ syncPending' = (saveError \/ syncPending)
       /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, saving,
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
          /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, confirmed, postPut, syncPending>>

CloseModal ==
  /\ editing
  /\ version < MaxWrites
  /\ editing' = FALSE
  /\ timerPending' = FALSE
  /\ IF items = DedupeBase THEN
       /\ saveError' = FALSE
       /\ syncPending' = TRUE
       /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, saving,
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
          /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, confirmed, postPut>>

WirePutOk ==
  /\ Len(wireQ) > 0
  /\ LET w == wireQ[1]
     IN /\ storePack' = w.val
        /\ wireQ' = Tail(wireQ)
        /\ postPut' = postPut \cup {[ver |-> w.ver, val |-> w.val, ok |-> TRUE]}
        /\ syncPending' = TRUE
        /\ UNCHANGED <<items, basePack, lastUserEdit, editing, saving, saveError, timerPending,
                       version, confirmed, submittedVer, submittedVal>>

WirePutErr ==
  /\ Len(wireQ) > 0
  /\ LET w == wireQ[1]
     IN /\ wireQ' = Tail(wireQ)
        /\ postPut' = postPut \cup {[ver |-> w.ver, val |-> w.val, ok |-> FALSE]}
        /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, saving, saveError, timerPending,
                       version, confirmed, submittedVer, submittedVal, syncPending>>

OnSaveSettle(w) ==
  /\ w \in postPut
  /\ postPut' = postPut \ {w}
  /\ LET isLatest == (submittedVer = w.ver)
     IN IF w.ok THEN
          LET newConfirmed == IF w.ver > confirmed THEN w.ver ELSE confirmed
              newBase      == IF w.ver > confirmed THEN w.val ELSE basePack
          IN /\ confirmed' = newConfirmed
             /\ basePack' = newBase
             /\ submittedVer' = IF isLatest THEN 0 ELSE submittedVer
             /\ submittedVal' = IF isLatest THEN 0 ELSE submittedVal
             /\ saving' = IF isLatest THEN FALSE ELSE saving
             /\ syncPending' = IF isLatest THEN TRUE ELSE syncPending
             /\ UNCHANGED <<items, storePack, lastUserEdit, editing, saveError, timerPending, version, wireQ>>
        ELSE
          /\ submittedVer' = IF isLatest THEN 0 ELSE submittedVer
          /\ submittedVal' = IF isLatest THEN 0 ELSE submittedVal
          /\ saveError' = IF isLatest THEN TRUE ELSE saveError
          /\ saving' = IF isLatest THEN FALSE ELSE saving
          /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, timerPending, version, confirmed, wireQ, syncPending>>

ExternalPackTick ==
  /\ ~syncPending
  /\ syncPending' = TRUE
  /\ UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, saving, saveError, timerPending,
                 version, confirmed, submittedVer, submittedVal, wireQ, postPut>>

SyncEffect ==
  /\ syncPending
  /\ syncPending' = FALSE
  /\ IF ~editing /\ ~saving /\ ~saveError THEN
       /\ basePack' = storePack
       /\ items' = storePack
       /\ UNCHANGED <<storePack, lastUserEdit, editing, saving, saveError, timerPending,
                      version, confirmed, submittedVer, submittedVal, wireQ, postPut>>
     ELSE
       UNCHANGED <<items, basePack, storePack, lastUserEdit, editing, saving, saveError, timerPending,
                   version, confirmed, submittedVer, submittedVal, wireQ, postPut>>

Next ==
  \/ OpenModal
  \/ \E v \in 1..(MaxEdits + 1) : UserEditInModal(v)
  \/ \E v \in 1..(MaxEdits + 1) : UserEditOutsideImmediate(v)
  \/ FlushSave
  \/ CloseModal
  \/ WirePutOk
  \/ WirePutErr
  \/ \E w \in postPut : OnSaveSettle(w)
  \/ ExternalPackTick
  \/ SyncEffect

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ items \in 1..(MaxEdits + 1)
  /\ basePack \in 1..(MaxEdits + 1)
  /\ storePack \in 1..(MaxEdits + 1)
  /\ lastUserEdit \in 1..(MaxEdits + 1)
  /\ editing \in BOOLEAN
  /\ saving \in BOOLEAN
  /\ saveError \in BOOLEAN
  /\ timerPending \in BOOLEAN

NoSilentDraftLoss ==
  items = lastUserEdit

NoFalseCleanOnUnsavedDraft ==
  (~saving /\ ~timerPending /\ ~saveError /\ Len(wireQ) = 0 /\ postPut = {}) => (items = storePack)

====
