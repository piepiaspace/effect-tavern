---- MODULE ConversationAttachmentScope ----
EXTENDS Naturals, FiniteSets

(*
  Model-checks what a chat run's tools may read by hash (#375): a request names bodies it does not carry (an attachment
  as `omitted="true"`, a large tool output as its excerpt), and `read_output`, `attachments.read` and
  `cards.unroll({ hash })` are to find each of them, on a log that branches and in a store that keeps a body while any
  branch names it. Promises:
  - NoDanglingOmittedTag: a hash the run's request names as omitted, its own line's among them, is read by all three
    tools from the write of the pending node to the end of the turn.
  - KeptOutputStaysReadable: an output kept in step k, or by a turn before this one, is read by `read_output` in every
    later step, though `file()` empties `blobs` at each step's start.
  - StrictBranchIsolation: no tool lists or reads a body that only another branch names (an abandoned retry or edit), or
    that was detached, whatever the store still holds.
  - NamedBodyStored: a body some node names is in the store, so a retry or an edit always has its attachments again.

  Run:
    timeout 60 everystate -workers 2 packages/runtime/spec/ConversationAttachmentScope.tla
    timeout 60 everystate -workers 2 -config packages/runtime/spec/ConversationAttachmentScopeBroken.cfg packages/runtime/spec/ConversationAttachmentScope.tla
    # or: vp run verify:spec

  Code mapping (packages/runtime/src/chat-session.ts unless named):
  - `command` -> `prepare` (the request built before the gate, bodies back in `blobs`: attachment-cas.ts
    `externalizeInput`)                                    -> Send, Retry, Edit
  - `run`: `checkRevision`, the node written pending by `file`, then attachment-cas.ts `chatBodies` -> Begin
  - a preflight refused as stale, or a run stopped before it wrote                  -> Withdraw
  - chat-tools.ts `chatResult` -> `keepOutput`                                      -> Keep
  - `onLoop` "step-start" -> `file` (commit, `blobs.clear()`)                       -> StepStart
  - `settle` (done, stopped, truncated, failed)                                     -> Settle
  - an aborted run writes nothing more, the next open sweeps its node to failed     -> Abort
  - server library-chats.ts `removeAttachment` -> `stripAttachment` (`Busy` in a run) -> Detach
  - `write` "drop", refused by the door in a run                                    -> Drop
  - server sqlite-chats.ts `readBlobs` (only what this chat's nodes name)           -> Stored

  Constants (TRUE is the design rule; each one off alone is caught, the Broken cfg turns them all off):
  - IncludePendingTurn : the scope holds the run's own line          (FALSE: NoDanglingOmittedTag, on the first turn)
  - ScopeToChain       : the scope is the active line, not the chat  (FALSE: StrictBranchIsolation)
  - RememberKept       : `keepOutput` puts the hash in the scope too (FALSE: KeptOutputStaysReadable, after a flush)
  - RecheckRevision    : a write after the preflight refuses it      (FALSE: NoDanglingOmittedTag, a detach between)
  - BusyWhileRunning   : no detach or drop while a run holds the chat (FALSE: NoDanglingOmittedTag, a detach within)

  Bounds: MaxNodes = 3 (a turn, its sibling, a turn after either), Hashes = {h1, h2}, MaxSteps = 2. An attachment and an
  output may share a hash. Every attachment on the line is taken as omitted and no window cuts the past: a request that
  sends some whole, or leaves turns out, names fewer hashes and asks less of the scope.
*)

CONSTANTS
  MaxNodes, MaxSteps, Hashes,
  IncludePendingTurn, ScopeToChain, RememberKept, RecheckRevision, BusyWhileRunning

VARIABLES
  node,     \* [Ids -> [parent, atts, outs, status]]: the log; `atts` its line's attachments, `outs` its kept outputs
  next,     \* the next node id
  cas,      \* the hashes whose bodies are in the store
  phase,    \* "idle", "prepared" (a request built, the gate not taken), "running"
  at,       \* the run's node
  under,    \* its parent, 0 at the root
  line,     \* the attachments of its line
  tags,     \* the hashes its request names as omitted
  stale,    \* the log was written since the request was built
  blobs,    \* bodies waiting for the run's next write
  held,     \* the scope: attachments `attachments.list` answers
  outputs,  \* the scope: outputs `read_output` finds beside them
  steps     \* steps begun after the first

run == <<phase, at, under, line, tags, stale, blobs, held, outputs, steps>>
vars == <<node, next, cas, run>>

Ids == 1..MaxNodes
Absent == [parent |-> 0, atts |-> {}, outs |-> {}, status |-> "none"]
Live(log) == {n \in Ids : log[n].status # "none"}
Names(log) == UNION {log[n].atts \cup log[n].outs : n \in Live(log)}

RECURSIVE Chain(_)
Chain(n) == IF n = 0 THEN {} ELSE {n} \cup Chain(node[n].parent)
AttsOf(ns) == UNION {node[n].atts : n \in ns}
OutsOf(ns) == UNION {node[n].outs : n \in ns}
RECURSIVE Below(_)
Below(ns) ==
  LET more == ns \cup {n \in Live(node) : node[n].parent \in ns}
  IN  IF more = ns THEN ns ELSE Below(more)

Idle ==
  /\ phase' = "idle" /\ at' = 0 /\ under' = 0 /\ steps' = 0 /\ stale' = FALSE
  /\ line' = {} /\ tags' = {} /\ blobs' = {} /\ held' = {} /\ outputs' = {}

Init ==
  /\ node = [n \in Ids |-> Absent]
  /\ next = 1
  /\ cas = {}
  /\ phase = "idle" /\ at = 0 /\ under = 0 /\ steps = 0 /\ stale = FALSE
  /\ line = {} /\ tags = {} /\ blobs = {} /\ held = {} /\ outputs = {}

\* What a read by hash finds: a body waiting for its write, else the store's, which answers for this chat's nodes alone.
Stored(h) == h \in cas /\ h \in Names(node)
ReadOutput(h) == h \in blobs \/ (h \in held \cup outputs /\ Stored(h))
ReadAttachment(h) == h \in held /\ (h \in blobs \/ Stored(h))  \* and cards.unroll({ hash }), by the same port

\* `prepare`: the request is built and every body of its line put in `blobs`, before the gate is asked.
Prepare(id, parent, atts) ==
  /\ phase = "idle"
  /\ id \in Ids
  /\ phase' = "prepared"
  /\ at' = id
  /\ under' = parent
  /\ line' = atts
  /\ tags' = AttsOf(Chain(parent)) \cup atts
  /\ blobs' = atts
  /\ UNCHANGED <<node, next, cas, stale, held, outputs, steps>>

Send == \E parent \in Live(node) \cup {0}, atts \in SUBSET Hashes : Prepare(next, parent, atts)
\* `again`: a failed turn with nothing written and nothing after it is asked in place, any other beside itself.
Retry(n) ==
  /\ \A h \in node[n].atts : Stored(h)
  /\ LET inPlace == node[n].status = "failed" /\ node[n].outs = {} /\ \A c \in Live(node) : node[c].parent # n
     IN  Prepare(IF inPlace THEN n ELSE next, node[n].parent, node[n].atts)
\* An edit's attachments: the turn's own again by hash, others in their place, or none.
Edit(n) == \E atts \in SUBSET Hashes : Prepare(next, node[n].parent, atts)

\* The gate taken, the revision checked and the node written pending are one step: nothing else writes in between.
Begin ==
  /\ phase = "prepared"
  /\ RecheckRevision => ~stale
  /\ phase' = "running"
  /\ node' = [node EXCEPT ![at] = [parent |-> under, atts |-> line, outs |-> {}, status |-> "pending"]]
  /\ next' = IF at = next THEN next + 1 ELSE next
  /\ cas' = cas \cup blobs
  /\ blobs' = {}
  /\ LET scope == IF ScopeToChain THEN Chain(under) ELSE Live(node)
     IN  /\ held' = AttsOf(scope) \cup (IF IncludePendingTurn THEN line ELSE {})
         /\ outputs' = OutsOf(scope)
  /\ UNCHANGED <<at, under, line, tags, stale, steps>>

Withdraw ==
  /\ phase = "prepared"
  /\ Idle
  /\ UNCHANGED <<node, next, cas>>

Keep(h) ==
  /\ phase = "running"
  /\ h \notin blobs
  /\ blobs' = blobs \cup {h}
  /\ outputs' = IF RememberKept THEN outputs \cup {h} ELSE outputs
  /\ UNCHANGED <<node, next, cas, phase, at, under, line, tags, stale, held, steps>>

\* `file`: the node with what its steps kept, their bodies in the same commit, and `blobs` emptied.
File(status) ==
  /\ node' = [node EXCEPT ![at].outs = @ \cup blobs, ![at].status = status]
  /\ cas' = cas \cup blobs
  /\ UNCHANGED next

StepStart ==
  /\ phase = "running"
  /\ steps < MaxSteps
  /\ File("pending")
  /\ blobs' = {}
  /\ steps' = steps + 1
  /\ UNCHANGED <<phase, at, under, line, tags, stale, held, outputs>>

\* A failed turn that wrote prose alone is "settled" here: it is asked again beside itself, as any other.
Settle ==
  /\ phase = "running"
  /\ \E status \in {"settled", "failed"} : File(status)
  /\ Idle

Abort ==
  /\ phase = "running"
  /\ node' = [node EXCEPT ![at].status = "failed"]
  /\ Idle
  /\ UNCHANGED <<next, cas>>

\* A write outside a run. A body no node names any more leaves the store, unless another conversation has it too.
Rewrite(log) ==
  /\ BusyWhileRunning => phase # "running"
  /\ node' = log
  /\ cas' \in {cas, cas \cap Names(log)}
  /\ stale' = (phase = "prepared")
  /\ UNCHANGED <<next, phase, at, under, line, tags, blobs, held, outputs, steps>>

Detach(n, h) == h \in node[n].atts /\ Rewrite([node EXCEPT ![n].atts = @ \ {h}])
Drop(n) == phase # "running" /\ Rewrite([m \in Ids |-> IF m \in Below({n}) THEN Absent ELSE node[m]])

Next ==
  \/ Send \/ Begin \/ Withdraw \/ StepStart \/ Settle \/ Abort
  \/ \E h \in Hashes : Keep(h)
  \/ \E n \in Live(node) : Retry(n) \/ Edit(n) \/ Drop(n)
  \/ \E n \in Live(node), h \in Hashes : Detach(n, h)

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------- properties

TypeOK ==
  /\ node \in [Ids -> [parent : 0..MaxNodes, atts : SUBSET Hashes, outs : SUBSET Hashes,
                       status : {"none", "pending", "settled", "failed"}]]
  /\ next \in 1..(MaxNodes + 1)
  /\ cas \subseteq Hashes
  /\ phase \in {"idle", "prepared", "running"}
  /\ at \in 0..MaxNodes /\ under \in 0..MaxNodes /\ steps \in 0..MaxSteps /\ stale \in BOOLEAN
  /\ line \subseteq Hashes /\ tags \subseteq Hashes /\ blobs \subseteq Hashes
  /\ held \subseteq Hashes /\ outputs \subseteq Hashes
  /\ \A n \in Live(node) : node[n].status = "pending" <=> (phase = "running" /\ n = at)

Running == phase = "running"
Active == Chain(at)

NoDanglingOmittedTag == Running => \A h \in tags : ReadOutput(h) /\ ReadAttachment(h)

KeptOutputStaysReadable == Running => \A h \in OutsOf(Active) \cup blobs : ReadOutput(h)

StrictBranchIsolation ==
  Running =>
    /\ held \subseteq AttsOf(Active)
    /\ \A h \in Hashes :
         /\ ReadAttachment(h) => h \in AttsOf(Active)
         /\ ReadOutput(h) => h \in AttsOf(Active) \cup OutsOf(Active) \cup blobs

NamedBodyStored == Names(node) \subseteq cas

====
