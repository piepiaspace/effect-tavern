---- MODULE CrossPackProduct ----
EXTENDS Sequences, Naturals

(*
  #273 design model, based on 81cc7cd and docs/writing-stand-sdd-brief.md.
  One card, two ordered mounts, one shared product id. A product's body token
  identifies its author. "empty" covers absent products and non-standalone
  patches. Each live pack has a checkpoint. Both product defaults may vary.
  A transition is one committed write. Pack mutation and reference pruning
  must commit together. Assembly writes validate against the live library.
  Concurrent HTTP requests are ordered by commit. Names, switches, other ids,
  historical outputs, client caching and SQLite crash recovery are outside
  this projection. Reset's metadata witness records the last shelf write.
  EveryState 0.4.1, -workers auto: 86,400 distinct, 2,059,441 generated,
  depth 11, 0.99 s wall time on the development machine. Broken: exit 12,
  NoDanglingLocalRefs after create empty, add inner, pick, revert.
  Run: vp run verify:spec
*)
CONSTANTS Packs, PruneOnCheckpointRevert
None == "none"
PackRows == {"absent", "empty", "on", "off"}
Defines(row) == row \in {"on", "off"}
Personas == {"follow", "explicit-null", "chosen"}
ShelfValues == [persona : Personas, tags : BOOLEAN]

VARIABLES packs, anchor, defaultPack, mounts, fromPack, on, cardHasInner,
          shelf, lastShelfWrite, leakedToggle
vars == <<packs, anchor, defaultPack, mounts, fromPack, on, cardHasInner,
          shelf, lastShelfWrite, leakedToggle>>

Init ==
  /\ packs = [p \in Packs |-> "absent"]
  /\ anchor = packs
  /\ defaultPack = None /\ mounts = <<>>
  /\ fromPack = None /\ on = "inherit" /\ cardHasInner = FALSE
  /\ shelf = [persona |-> "follow", tags |-> FALSE]
  /\ lastShelfWrite = shelf
  /\ leakedToggle = FALSE

Mounted == {mounts[i] : i \in 1..Len(mounts)}
Without(p) == SelectSeq(mounts, LAMBDA q : q /= p)
Alive == {p \in Packs : packs[p] /= "absent"}
Declared == {p \in Packs : Defines(packs[p])}

\* runtime/src/layer.ts authorRows and authoredProducts. The last mounted declaration wins.
\* The card has a fixed authored on=TRUE. Mounted rows may toggle it.
MountedDefs == SelectSeq(mounts, LAMBDA p : p \in Declared)
LastMount == IF Len(MountedDefs) = 0 THEN None ELSE MountedDefs[Len(MountedDefs)]
LowerOwner ==
  IF cardHasInner THEN "card"
  ELSE IF LastMount /= None THEN LastMount
  ELSE IF defaultPack \in Declared THEN defaultPack ELSE None
LowerOn ==
  IF LastMount /= None THEN packs[LastMount]
  ELSE IF cardHasInner THEN "on"
  ELSE IF defaultPack \in Declared THEN packs[defaultPack] ELSE "off"

Item(owner, body, enabled) == [from |-> owner, body |-> body, on |-> enabled]
Lower == Item(LowerOwner, LowerOwner, LowerOn)
Resolve(pick, enabled) ==
  IF pick = None
  THEN IF enabled = "inherit" \/ LowerOwner = None THEN Lower
       ELSE [Lower EXCEPT !.on = enabled]
  ELSE IF cardHasInner \/ pick \notin Declared THEN Lower
       ELSE Item(pick, pick, enabled)
Effective == Resolve(fromPack, on)

\* server/src/sqlite-assembly.ts prunePack, used by packs.put/del and pack revert. A removed pick
\* loses the entire row, including its on bit. A bare toggle survives.
Prune(p, newRow) ==
  IF fromPack = p /\ ~Defines(newRow)
  THEN /\ fromPack' = None /\ on' = "inherit"
  ELSE UNCHANGED <<fromPack, on>>

\* server/src/sqlite.ts packs.put writes the working pack, initial anchor and reference pruning together.
CreateOrEditPackProduct(p, row) ==
  /\ row /= packs[p]
  /\ packs' = [packs EXCEPT ![p] = row]
  /\ anchor' = IF packs[p] = "absent" THEN [anchor EXCEPT ![p] = row] ELSE anchor
  /\ Prune(p, row)
  /\ UNCHANGED <<defaultPack, mounts, cardHasInner, shelf, lastShelfWrite>>

\* server/src/library.ts checkpoints.mutate (pin) and data.checkpoints.pin.
PinPackCheckpoint(p) ==
  /\ packs[p] /= anchor[p]
  /\ anchor' = [anchor EXCEPT ![p] = packs[p]]
  /\ UNCHANGED <<packs, defaultPack, mounts, fromPack, on, cardHasInner, shelf, lastShelfWrite>>

\* server/src/library.ts checkpoints.mutate (revert) and revert("pack") via data.packs.put.
RevertPackCheckpoint(p) ==
  /\ packs[p] /= anchor[p]
  /\ packs' = [packs EXCEPT ![p] = anchor[p]]
  /\ IF PruneOnCheckpointRevert THEN Prune(p, anchor[p])
     ELSE UNCHANGED <<fromPack, on>>
  /\ UNCHANGED <<anchor, defaultPack, mounts, cardHasInner, shelf, lastShelfWrite>>

\* server/src/library.ts packs.del removes the pack, its default mark and its references.
DeletePack(p) ==
  /\ p \in Alive
  /\ packs' = [packs EXCEPT ![p] = "absent"]
  /\ anchor' = [anchor EXCEPT ![p] = "absent"]
  /\ defaultPack' = IF defaultPack = p THEN None ELSE defaultPack
  /\ mounts' = Without(p)
  /\ Prune(p, "absent")
  /\ UNCHANGED <<cardHasInner, shelf, lastShelfWrite>>

\* server/src/library.ts packs.put with default=true or false changes the defaultPack.
ToggleDefaultPack(p) ==
  /\ p \in Alive
  /\ defaultPack' = IF defaultPack = p THEN None ELSE p
  /\ UNCHANGED <<packs, anchor, mounts, fromPack, on, cardHasInner, shelf, lastShelfWrite>>

\* client/src/pack.ts toggleMount via server/src/library.ts locals.assembly.
ToggleMount(p) ==
  /\ p \in Alive
  /\ mounts' = IF p \in Mounted THEN Without(p) ELSE Append(mounts, p)
  /\ UNCHANGED <<packs, anchor, defaultPack, fromPack, on, cardHasInner, shelf, lastShelfWrite>>

\* server/src/shelf.ts install with replace changes the card product declaration.
ToggleCardDefinesInner ==
  /\ cardHasInner' = ~cardHasInner
  /\ UNCHANGED <<packs, anchor, defaultPack, mounts, fromPack, on, shelf, lastShelfWrite>>

\* PUT /local/assembly. A delayed pick for a missing declaration is filtered
\* at commit (the full slice replaces the previous pick). Card lock is also
\* checked by Resolve if the creator adds a card product after a valid pick.
\* client/src/writing.tsx writeRef with fromPack via server/src/library.ts locals.assembly.
PickCrossPackProduct(p, enabled) ==
  /\ ~cardHasInner
  /\ fromPack' = IF p \in Declared THEN p ELSE None
  /\ on' = IF p \in Declared THEN enabled ELSE "inherit"
  /\ UNCHANGED <<packs, anchor, defaultPack, mounts, cardHasInner, shelf, lastShelfWrite>>

\* client/src/writing.tsx writeRef without a reference removes the single-product pick.
DropCrossPackProduct ==
  /\ fromPack \in Packs
  /\ fromPack' = None /\ on' = "inherit"
  /\ UNCHANGED <<packs, anchor, defaultPack, mounts, cardHasInner, shelf, lastShelfWrite>>

\* client/src/writing.tsx writeRef updates on in the assembly, retaining an explicit pack reference.
FlipProductOn(enabled) ==
  /\ Effective.from /= None
  /\ fromPack' = IF cardHasInner THEN None ELSE fromPack
  /\ on' = enabled
  /\ UNCHANGED <<packs, anchor, defaultPack, mounts, cardHasInner, shelf, lastShelfWrite>>

\* server/src/library.ts locals.write replaces persona and tags.
SetShelfMeta(meta) ==
  /\ meta /= shelf
  /\ shelf' = meta /\ lastShelfWrite' = meta
  /\ UNCHANGED <<packs, anchor, defaultPack, mounts, fromPack, on, cardHasInner>>

\* server/src/library.ts locals.assembly(card, {}) clears the assembly slice.
ResetLocalAssembly ==
  /\ mounts' = <<>> /\ fromPack' = None /\ on' = "inherit"
  /\ UNCHANGED <<packs, anchor, defaultPack, cardHasInner, shelf, lastShelfWrite>>

Actions ==
  \/ \E p \in Packs :
       \/ \E row \in {"empty", "on", "off"} : CreateOrEditPackProduct(p, row)
       \/ PinPackCheckpoint(p) \/ RevertPackCheckpoint(p) \/ DeletePack(p)
       \/ ToggleDefaultPack(p) \/ ToggleMount(p)
       \/ \E enabled \in {"on", "off"} : PickCrossPackProduct(p, enabled)
  \/ DropCrossPackProduct \/ (\E enabled \in {"on", "off"} : FlipProductOn(enabled))
  \/ ToggleCardDefinesInner
  \/ (\E meta \in ShelfValues : SetShelfMeta(meta)) \/ ResetLocalAssembly

\* A removed single-item reference must take its on bit with it. Otherwise
\* the surviving bare toggle can silently override a different pack's inner.
Next ==
  /\ Actions
  /\ leakedToggle' = (packs' /= packs /\ fromPack \in Packs /\ fromPack' = None /\ on' /= "inherit")

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ packs \in [Packs -> PackRows] /\ anchor \in [Packs -> PackRows]
  /\ \A p \in Packs : (packs[p] = "absent") = (anchor[p] = "absent")
  /\ defaultPack \in Alive \cup {None}
  /\ Len(mounts) <= 2 /\ Mounted \subseteq Packs
  /\ \A i,j \in 1..Len(mounts) : (mounts[i] = mounts[j]) => (i = j)
  /\ fromPack \in Packs \cup {None} /\ on \in {"on", "off"} \cup {"inherit"}
  /\ fromPack \in Packs => on \in {"on", "off"}
  /\ leakedToggle \in BOOLEAN /\ cardHasInner \in BOOLEAN /\ shelf \in ShelfValues /\ lastShelfWrite \in ShelfValues

NoCrossPackMasquerade ==
  /\ ~leakedToggle
  /\ Effective.from \in Packs => (Effective.from \in Declared /\ Effective.body = Effective.from)
  /\ (~cardHasInner /\ fromPack \in Declared) => Effective = Item(fromPack, fromPack, on)
  \* Probe stale inputs too: successful atomic pruning otherwise hides this
  \* resolver branch from every reachable persisted assembly.
  /\ \A p \in Packs \ Declared, enabled \in {"on", "off"} : Resolve(p, enabled) = Lower

CardProductImmutable ==
  cardHasInner => (Effective.from = "card" /\ Effective.body = "card" /\
                   (fromPack \in Packs => Effective.on = LowerOn))

NoDanglingLocalRefs ==
  /\ Mounted \subseteq Alive
  /\ fromPack \in Declared \cup {None}

ResetPreservesShelfMeta == shelf = lastShelfWrite

====
