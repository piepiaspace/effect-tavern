---- MODULE MediaLeaseGc ----
EXTENDS Naturals, FiniteSets, TLC

(*
  Model-checks the two-phase media lease and GC lifecycle (#371: external-mcp.ts, media-cas.ts, sqlite-media.ts,
  sqlite-log.ts, sqlite-cards.ts, sqlite-stories.ts, sqlite-chats.ts).

  An external MCP tool writes image/audio bytes into content-addressed storage (`MediaCas`) while holding an in-flight
  `LeasedMediaCas` hash lease, then atomically records `media_blob` + `media_stage(lease, story, hash)` in SQLite.
  Concurrent card saves / pins / deletes, node amends, branch drops, run finishes, and startup sweeps run `mediaGcStep`
  in SQLite and hand deleted hashes to `leasedMediaCas.deleteMany` after commit.

  Three promises:
  - NoLiveMediaDeleted: no hash referenced by a card, a surviving node, an active run's staged lease, or an in-flight
    `cas.put` ever vanishes from `cas` (and every SQLite-referenced hash stays in `media_blob`).
  - NoBlobLeakWhenIdle: once every run has finished (or had its crashed lease swept), every node dropped, and no card
    holds any reference, `media_blob` and `media_stage` are completely empty (no orphaned DB pointers).
  - NoOrphanBytes: a hash in `cas` is one `media_blob` names, one whose delete is in flight, or one still being put. A
    story deleted between `put` and `stage` leaves nothing behind; only a crash there does (`lost`).

  Run:
    timeout 60 everystate -workers 2 packages/server/spec/MediaLeaseGc.tla
    timeout 60 everystate -workers 2 -config packages/server/spec/MediaLeaseGcBroken.cfg packages/server/spec/MediaLeaseGc.tla
    # or: vp run verify:spec

  Code mapping:
  - external-mcp.ts `media.acquire` + `media.put`        -> PutCas
  - sqlite-media.ts `data.media.stage` + `media.release` -> StageMedia
  - external-mcp.ts `catch` (`data.media.holds`) + media-cas.ts `discard`      -> StageFails
  - sqlite-log.ts `write` + sqlite-media.ts `nodeMediaSteps` (+ `mediaGcStep`) -> CommitNode
  - external-mcp.ts `release` -> sqlite-media.ts `finish` (+ `mediaGcStep`)    -> FinishLease
  - process crash mid-run / sqlite-media.ts `sweep` on restart                 -> CrashRun, SweepExpired
  - sqlite-log.ts `dropped` / sqlite-stories.ts `del` / sqlite-chats.ts `del`  -> DropNode, DropStory (under a run)
  - sqlite-media.ts `legacy_node_media` (v52: filled once, let go with its node) -> legacyRef in Init, DropNode, DropStory
  - sqlite-cards.ts / shelf.ts card media add, drop, or concurrent save GC     -> CardAdd, CardDrop, CardGc
  - media-cas.ts `leasedMediaCas.deleteMany` async inner deletion              -> CasDelete

  Constants:
  - GuardStage: TRUE includes `not exists (select 1 from media_stage ...)` in `GC_SQL` (FALSE in MediaLeaseGcBroken.cfg
    omits it, allowing a concurrent `CardGc` + `CasDelete` to unlink a live run's staged hash -> exit 12).

  Bounds: MaxRuns = 2, Hashes = {h1, h2}.
  Confirmed against branch `fix/378-wave1a-backend-p0`.
*)

CONSTANTS MaxRuns, Hashes, None, GuardStage

VARIABLES
  cas,        \* bytes currently present in MediaCas
  blob,       \* rows currently present in SQLite media_blob
  pendingDel, \* hashes released by SQLite GC whose async inner.deleteMany is still in flight
  cardRef,    \* hashes referenced by card_media / anchor_media
  nodeRef,    \* [Runs -> SUBSET Hashes]: hashes in node_media owned by each run's node
  legacyRef,  \* hashes in legacy_node_media, all of run 1's node: what its text names from before v52
  stage,      \* [Runs -> SUBSET Hashes]: hashes in media_stage held by each run's lease
  putting,    \* [Runs -> Hashes \cup {None}]: in-flight LeasedMediaCas.acquire(h) + put(h) before stage
  phase,      \* [Runs -> {"active", "crashed", "done"}]
  gone,       \* runs whose story was deleted under them (each run is of its own story)
  lost        \* hashes whose put a crash cut off before any pointer was written

vars == <<cas, blob, pendingDel, cardRef, nodeRef, legacyRef, stage, putting, phase, gone, lost>>
Runs == 1..MaxRuns
Perms == Permutations(Hashes)

Init ==
  /\ legacyRef \in SUBSET Hashes
  /\ cas = legacyRef
  /\ blob = legacyRef
  /\ pendingDel = {}
  /\ cardRef = {}
  /\ nodeRef = [r \in Runs |-> {}]
  /\ stage = [r \in Runs |-> {}]
  /\ putting = [r \in Runs |-> None]
  /\ phase = [r \in Runs |-> "active"]
  /\ gone = {}
  /\ lost = {}

LiveNode(nr) == UNION { nr[r] : r \in Runs }
LegacyOf(r) == IF r = 1 THEN legacyRef ELSE {}
LiveStage(st) == UNION { st[r] : r \in Runs }
LivePutting == { putting[r] : r \in Runs } \ {None}

Reachable(cr, nr, lg, st) ==
  cr \cup LiveNode(nr) \cup lg \cup (IF GuardStage THEN LiveStage(st) ELSE {})

\* Atomic SQLite mediaGcStep() + synchronous leasedMediaCas.deleteMany filter (skips hashes held by `putting`).
Gc(b, cr, nr, lg, st) ==
  LET dead == b \ Reachable(cr, nr, lg, st)
  IN  /\ blob' = b \ dead
      /\ pendingDel' = pendingDel \cup (dead \ LivePutting)

\* Phase 1 of external media storage: acquire in-flight CAS lease (awaiting any pending delete of h) and put bytes.
PutCas(r, h) ==
  /\ phase[r] = "active"
  /\ putting[r] = None
  /\ h \notin pendingDel
  /\ putting' = [putting EXCEPT ![r] = h]
  /\ cas' = cas \cup {h}
  /\ UNCHANGED <<blob, pendingDel, cardRef, nodeRef, stage, phase, legacyRef, gone, lost>>

\* Phase 2 of external media storage: atomic SQLite media_blob + media_stage insert, then release in-flight CAS lease.
StageMedia(r) ==
  /\ phase[r] = "active"
  /\ r \notin gone
  /\ putting[r] # None
  /\ LET h == putting[r]
     IN  /\ blob' = blob \cup {h}
         /\ stage' = [stage EXCEPT ![r] = @ \cup {h}]
         /\ putting' = [putting EXCEPT ![r] = None]
  /\ UNCHANGED <<cas, pendingDel, cardRef, nodeRef, phase, legacyRef, gone, lost>>

\* Phase 2 refused by the foreign key: the run's story is gone. Bytes no row names are taken back before the CAS lease is
\* released, unless another put of them is in flight, whose own end sees to them.
StageFails(r) ==
  /\ phase[r] = "active"
  /\ r \in gone
  /\ putting[r] # None
  /\ LET h == putting[r]
         others == { putting[x] : x \in Runs \ {r} }
     IN  pendingDel' = IF h \in blob \cup others THEN pendingDel ELSE pendingDel \cup {h}
  /\ putting' = [putting EXCEPT ![r] = None]
  /\ UNCHANGED <<cas, blob, cardRef, nodeRef, legacyRef, stage, phase, gone, lost>>

\* Node upsert (sqlite-log.ts `write` + `nodeMediaSteps`): moves node_media[r] to what the node's structured records name
\* (sqlite-refs.ts `mediaNamed`; `adopt \cap blob`, `select ... from media_blob where hash in (...)`), removes adopted
\* hashes from this run's own media_stage (`where lease=? and story=?`), and runs mediaGcStep when the node let one go.
CommitNode(r, adopt) ==
  /\ phase[r] = "active"
  /\ r \notin gone
  /\ putting[r] = None
  /\ LET letGo == nodeRef[r] \ adopt # {}
         adopted == adopt \cap blob
         nextNode == [nodeRef EXCEPT ![r] = adopted]
         nextStage == [stage EXCEPT ![r] = @ \ adopted]
     IN  /\ nodeRef' = nextNode
         /\ stage' = nextStage
         /\ IF letGo
            THEN Gc(blob, cardRef, nextNode, legacyRef, nextStage)
            ELSE UNCHANGED <<blob, pendingDel>>
  /\ UNCHANGED <<cas, cardRef, putting, phase, legacyRef, gone, lost>>

\* Normal run completion / Stop / cancellation (external-mcp.ts `release` -> `data.media.finish`):
\* drops any remaining unadopted media_stage rows for this run and runs mediaGcStep atomically.
FinishLease(r) ==
  /\ phase[r] = "active"
  /\ putting[r] = None
  /\ LET nextStage == [stage EXCEPT ![r] = {}]
     IN  /\ phase' = [phase EXCEPT ![r] = "done"]
         /\ stage' = nextStage
         /\ Gc(blob, cardRef, nodeRef, legacyRef, nextStage)
  /\ UNCHANGED <<cas, cardRef, nodeRef, putting, legacyRef, gone, lost>>

\* Unclean crash mid-run: in-memory CAS lease disappears, SQLite media_stage rows remain until startup sweep.
CrashRun(r) ==
  /\ phase[r] = "active"
  /\ phase' = [phase EXCEPT ![r] = "crashed"]
  /\ putting' = [putting EXCEPT ![r] = None]
  /\ lost' = lost \cup ({putting[r]} \ {None})
  /\ UNCHANGED <<cas, blob, pendingDel, cardRef, nodeRef, legacyRef, stage, gone>>

\* Startup sweep of expired leases (library.ts -> `data.media.sweep`): only runs for crashed/expired leases.
SweepExpired(r) ==
  /\ phase[r] = "crashed"
  /\ LET nextStage == [stage EXCEPT ![r] = {}]
     IN  /\ phase' = [phase EXCEPT ![r] = "done"]
         /\ stage' = nextStage
         /\ Gc(blob, cardRef, nodeRef, legacyRef, nextStage)
  /\ UNCHANGED <<cas, cardRef, nodeRef, putting, legacyRef, gone, lost>>

\* Branch drop or story/chat deletion (sqlite-log.ts `dropped` / sqlite-stories.ts `del` / sqlite-chats.ts `del`).
DropNode(r) ==
  /\ phase[r] = "done"
  /\ nodeRef[r] \cup LegacyOf(r) # {}
  /\ LET nextNode == [nodeRef EXCEPT ![r] = {}]
         nextLegacy == legacyRef \ LegacyOf(r)
     IN  /\ nodeRef' = nextNode
         /\ legacyRef' = nextLegacy
         /\ Gc(blob, cardRef, nextNode, nextLegacy, stage)
  /\ UNCHANGED <<cas, cardRef, stage, putting, phase, gone, lost>>

\* The same deletion while the run goes on: its staged rows cascade with the story, whatever it is putting.
DropStory(r) ==
  /\ phase[r] = "active"
  /\ r \notin gone
  /\ LET nextNode == [nodeRef EXCEPT ![r] = {}]
         nextLegacy == legacyRef \ LegacyOf(r)
         nextStage == [stage EXCEPT ![r] = {}]
     IN  /\ nodeRef' = nextNode
         /\ legacyRef' = nextLegacy
         /\ stage' = nextStage
         /\ Gc(blob, cardRef, nextNode, nextLegacy, nextStage)
  /\ gone' = gone \cup {r}
  /\ UNCHANGED <<cas, cardRef, putting, phase, lost>>

\* Concurrent card install / save adding a bundle hash (with CAS lease acquire + put + bindMedia).
CardAdd(h) ==
  /\ h \notin cardRef
  /\ h \notin pendingDel
  /\ cas' = cas \cup {h}
  /\ blob' = blob \cup {h}
  /\ cardRef' = cardRef \cup {h}
  /\ UNCHANGED <<pendingDel, nodeRef, stage, putting, phase, legacyRef, gone, lost>>

\* Concurrent card pin / delete dropping a card hash and running mediaGcStep.
CardDrop(h) ==
  /\ h \in cardRef
  /\ LET nextCard == cardRef \ {h}
     IN  /\ cardRef' = nextCard
         /\ Gc(blob, nextCard, nodeRef, legacyRef, stage)
  /\ UNCHANGED <<cas, nodeRef, stage, putting, phase, legacyRef, gone, lost>>

\* Concurrent card save / pin running mediaGcStep even when card_media keeps its current hashes.
CardGc ==
  /\ Gc(blob, cardRef, nodeRef, legacyRef, stage)
  /\ UNCHANGED <<cas, cardRef, nodeRef, stage, putting, phase, legacyRef, gone, lost>>

\* Async inner.deleteMany completing for a hash previously released by SQLite GC.
CasDelete(h) ==
  /\ h \in pendingDel
  /\ cas' = cas \ {h}
  /\ pendingDel' = pendingDel \ {h}
  /\ UNCHANGED <<blob, cardRef, nodeRef, stage, putting, phase, legacyRef, gone, lost>>

Next ==
  \/ \E r \in Runs, h \in Hashes : PutCas(r, h)
  \/ \E r \in Runs : StageMedia(r) \/ StageFails(r) \/ DropStory(r) \/ FinishLease(r) \/ CrashRun(r) \/ SweepExpired(r) \/ DropNode(r)
  \/ \E r \in Runs, adopt \in SUBSET Hashes : CommitNode(r, adopt)
  \/ \E h \in Hashes : CardAdd(h) \/ CardDrop(h) \/ CasDelete(h)
  \/ CardGc

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ cas \subseteq Hashes
  /\ blob \subseteq Hashes
  /\ pendingDel \subseteq Hashes
  /\ cardRef \subseteq Hashes
  /\ nodeRef \in [Runs -> SUBSET Hashes]
  /\ stage \in [Runs -> SUBSET Hashes]
  /\ putting \in [Runs -> Hashes \cup {None}]
  /\ phase \in [Runs -> {"active", "crashed", "done"}]
  /\ legacyRef \subseteq Hashes
  /\ gone \subseteq Runs
  /\ lost \subseteq Hashes

ActiveStaged == UNION { stage[r] : r \in { x \in Runs : phase[x] = "active" } }

\* Core safety promise: no hash referenced by a card, a surviving node, or an active run ever disappears from MediaCas.
NoLiveMediaDeleted ==
  (cardRef \cup LiveNode(nodeRef) \cup legacyRef \cup ActiveStaged \cup LivePutting) \subseteq cas

\* Every SQLite-referenced hash (card, surviving node, or active run's lease) stays backed by media_blob.
LiveRefsInBlob ==
  (cardRef \cup LiveNode(nodeRef) \cup legacyRef \cup ActiveStaged) \subseteq blob

\* An async CAS deletion never overlaps with a live media_blob row or an in-flight media.acquire lease.
NoOverlapPendingDel ==
  /\ (blob \cap pendingDel) = {}
  /\ (LivePutting \cap pendingDel) = {}

\* Bytes nothing names are on their way out, or a crash left them.
NoOrphanBytes ==
  (cas \ lost) \subseteq (blob \cup pendingDel \cup LivePutting)

\* Once every run is done, every node dropped, and no card holds refs, SQLite retains zero orphaned blobs or leases.
NoBlobLeakWhenIdle ==
  (/\ \A r \in Runs : phase[r] = "done" /\ nodeRef[r] = {}
   /\ legacyRef = {}
   /\ cardRef = {}) => (blob = {} /\ LiveStage(stage) = {})

====
