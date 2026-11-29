---- MODULE CrossPackProduct ----
EXTENDS Sequences, Naturals

(*
  #273 design model, based on 4f3407a and docs/writing-stand-sdd-brief.md.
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

VARIABLES work, anchor, star, mounts, localPick, localOn, cardHasInner,
          shelf, lastShelfWrite, leakedToggle
vars == <<work, anchor, star, mounts, localPick, localOn, cardHasInner,
          shelf, lastShelfWrite, leakedToggle>>

Init ==
  /\ work = [p \in Packs |-> "absent"]
  /\ anchor = work
  /\ star = None /\ mounts = <<>>
  /\ localPick = None /\ localOn = "inherit" /\ cardHasInner = FALSE
  /\ shelf = [persona |-> "follow", tags |-> FALSE]
  /\ lastShelfWrite = shelf
  /\ leakedToggle = FALSE

Mounted == {mounts[i] : i \in 1..Len(mounts)}
Without(p) == SelectSeq(mounts, LAMBDA q : q /= p)
Alive == {p \in Packs : work[p] /= "absent"}
Declared == {p \in Packs : Defines(work[p])}

\* layer.ts authorRows / product merge. The last mounted declaration wins.
\* The card has a fixed authored on=TRUE. Mounted rows may toggle it.
MountedDefs == SelectSeq(mounts, LAMBDA p : p \in Declared)
LastMount == IF Len(MountedDefs) = 0 THEN None ELSE MountedDefs[Len(MountedDefs)]
LowerOwner ==
  IF cardHasInner THEN "card"
  ELSE IF LastMount /= None THEN LastMount
  ELSE IF star \in Declared THEN star ELSE None
LowerOn ==
  IF LastMount /= None THEN work[LastMount]
  ELSE IF cardHasInner THEN "on"
  ELSE IF star \in Declared THEN work[star] ELSE "off"

Item(owner, body, on) == [from |-> owner, body |-> body, on |-> on]
Lower == Item(LowerOwner, LowerOwner, LowerOn)
Resolve(pick, on) ==
  IF pick = None
  THEN IF on = "inherit" \/ LowerOwner = None THEN Lower
       ELSE [Lower EXCEPT !.on = on]
  ELSE IF cardHasInner \/ pick \notin Declared THEN Lower
       ELSE Item(pick, pick, on)
Effective == Resolve(localPick, localOn)

\* library.ts packs.put/del and revert("pack"). A removed explicit pick
\* loses the entire row, including its on bit. A bare toggle survives.
Prune(p, newRow) ==
  IF localPick = p /\ ~Defines(newRow)
  THEN /\ localPick' = None /\ localOn' = "inherit"
  ELSE UNCHANGED <<localPick, localOn>>

CreateOrEditPackProduct(p, row) ==
  /\ row /= work[p]
  /\ work' = [work EXCEPT ![p] = row]
  /\ anchor' = IF work[p] = "absent" THEN [anchor EXCEPT ![p] = row] ELSE anchor
  /\ Prune(p, row)
  /\ UNCHANGED <<star, mounts, cardHasInner, shelf, lastShelfWrite>>

PinPackCheckpoint(p) ==
  /\ work[p] /= anchor[p]
  /\ anchor' = [anchor EXCEPT ![p] = work[p]]
  /\ UNCHANGED <<work, star, mounts, localPick, localOn, cardHasInner, shelf, lastShelfWrite>>

RevertPackCheckpoint(p) ==
  /\ work[p] /= anchor[p]
  /\ work' = [work EXCEPT ![p] = anchor[p]]
  /\ IF PruneOnCheckpointRevert THEN Prune(p, anchor[p])
     ELSE UNCHANGED <<localPick, localOn>>
  /\ UNCHANGED <<anchor, star, mounts, cardHasInner, shelf, lastShelfWrite>>

DeletePack(p) ==
  /\ p \in Alive
  /\ work' = [work EXCEPT ![p] = "absent"]
  /\ anchor' = [anchor EXCEPT ![p] = "absent"]
  /\ star' = IF star = p THEN None ELSE star
  /\ mounts' = Without(p)
  /\ Prune(p, "absent")
  /\ UNCHANGED <<cardHasInner, shelf, lastShelfWrite>>

\* library.ts packs.put(default), assembly mount order, and workshop card edits.
ToggleDefaultPack(p) ==
  /\ p \in Alive
  /\ star' = IF star = p THEN None ELSE p
  /\ UNCHANGED <<work, anchor, mounts, localPick, localOn, cardHasInner, shelf, lastShelfWrite>>

ToggleMount(p) ==
  /\ p \in Alive
  /\ mounts' = IF p \in Mounted THEN Without(p) ELSE Append(mounts, p)
  /\ UNCHANGED <<work, anchor, star, localPick, localOn, cardHasInner, shelf, lastShelfWrite>>

ToggleCardDefinesInner ==
  /\ cardHasInner' = ~cardHasInner
  /\ UNCHANGED <<work, anchor, star, mounts, localPick, localOn, shelf, lastShelfWrite>>

\* PUT /local/assembly. A delayed pick for a missing declaration is filtered
\* at commit (the full slice replaces the previous pick). Card lock is also
\* checked by Resolve if the creator adds a card product after a valid pick.
PickCrossPackProduct(p, on) ==
  /\ ~cardHasInner
  /\ localPick' = IF p \in Declared THEN p ELSE None
  /\ localOn' = IF p \in Declared THEN on ELSE "inherit"
  /\ UNCHANGED <<work, anchor, star, mounts, cardHasInner, shelf, lastShelfWrite>>

DropCrossPackProduct ==
  /\ localPick \in Packs
  /\ localPick' = None /\ localOn' = "inherit"
  /\ UNCHANGED <<work, anchor, star, mounts, cardHasInner, shelf, lastShelfWrite>>

FlipProductOn(on) ==
  /\ Effective.from /= None
  /\ localPick' = IF cardHasInner THEN None ELSE localPick
  /\ localOn' = on
  /\ UNCHANGED <<work, anchor, star, mounts, cardHasInner, shelf, lastShelfWrite>>

\* PUT /local (shelf fields) and PUT /local/assembly {} (all assembly fields).
SetShelfMeta(meta) ==
  /\ meta /= shelf
  /\ shelf' = meta /\ lastShelfWrite' = meta
  /\ UNCHANGED <<work, anchor, star, mounts, localPick, localOn, cardHasInner>>

ResetLocalAssembly ==
  /\ mounts' = <<>> /\ localPick' = None /\ localOn' = "inherit"
  /\ UNCHANGED <<work, anchor, star, cardHasInner, shelf, lastShelfWrite>>

Actions ==
  \/ \E p \in Packs :
       \/ \E row \in {"empty", "on", "off"} : CreateOrEditPackProduct(p, row)
       \/ PinPackCheckpoint(p) \/ RevertPackCheckpoint(p) \/ DeletePack(p)
       \/ ToggleDefaultPack(p) \/ ToggleMount(p)
       \/ \E on \in {"on", "off"} : PickCrossPackProduct(p, on)
  \/ DropCrossPackProduct \/ (\E on \in {"on", "off"} : FlipProductOn(on))
  \/ ToggleCardDefinesInner
  \/ (\E meta \in ShelfValues : SetShelfMeta(meta)) \/ ResetLocalAssembly

\* A removed single-item reference must take its on bit with it. Otherwise
\* the surviving bare toggle can silently override a different pack's inner.
Next ==
  /\ Actions
  /\ leakedToggle' = (work' /= work /\ localPick \in Packs /\ localPick' = None /\ localOn' /= "inherit")

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ work \in [Packs -> PackRows] /\ anchor \in [Packs -> PackRows]
  /\ \A p \in Packs : (work[p] = "absent") = (anchor[p] = "absent")
  /\ star \in Alive \cup {None}
  /\ Len(mounts) <= 2 /\ Mounted \subseteq Packs
  /\ \A i,j \in 1..Len(mounts) : (mounts[i] = mounts[j]) => (i = j)
  /\ localPick \in Packs \cup {None} /\ localOn \in {"on", "off"} \cup {"inherit"}
  /\ localPick \in Packs => localOn \in {"on", "off"}
  /\ leakedToggle \in BOOLEAN /\ cardHasInner \in BOOLEAN /\ shelf \in ShelfValues /\ lastShelfWrite \in ShelfValues

NoCrossPackMasquerade ==
  /\ ~leakedToggle
  /\ Effective.from \in Packs => (Effective.from \in Declared /\ Effective.body = Effective.from)
  /\ (~cardHasInner /\ localPick \in Declared) => Effective = Item(localPick, localPick, localOn)
  \* Probe stale inputs too: successful atomic pruning otherwise hides this
  \* resolver branch from every reachable persisted assembly.
  /\ \A p \in Packs \ Declared, on \in {"on", "off"} : Resolve(p, on) = Lower

CardProductImmutable ==
  cardHasInner => (Effective.from = "card" /\ Effective.body = "card" /\
                   (localPick \in Packs => Effective.on = LowerOn))

NoDanglingLocalRefs ==
  /\ Mounted \subseteq Alive
  /\ localPick \in Declared \cup {None}

ResetPreservesShelfMeta == shelf = lastShelfWrite

====
