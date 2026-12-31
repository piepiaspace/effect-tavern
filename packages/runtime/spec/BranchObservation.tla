------------------------- MODULE BranchObservation -------------------------
EXTENDS Naturals, Sequences, FiniteSets

(** What a request tells of the turns that left its window, while those records are written beside the conversation:
    a branching log, one run at a time (tool steps, `ask_user` suspension, hot answer, crash and cold resume) and one
    background reader whose answer lands late on an ancestor. Chat's `Sweep.observe` and a story's dream follow one law
    here, so the model joins them: only a story opens on a `reset`, only a chat suspends.
      Start / Retry           chat-session-plan.ts `prepareChat` -> chat-request.ts `chatRequest` (send, retry, edit)
      Step / Answer / Leave   chat-session-agent.ts: every step goes on over the request the run left with
      ColdResume              chat-session-plan.ts `restoreChat`: the messages of the call trace, not a new assembly
      Observe / Land          chat-observe.ts `observationSlice`, chat-session.ts `observe` (dreamer.ts `prepareDream`)
      Remembered              epoch.ts `memoryEpoch`; Cut: projection.ts `resolveDeterministicWindow`
    A record is modelled by the turns its writer had read (`facts`), a turn's reasoning by the request it was signed over.
    Left out: chapters (they move no memory; context-projection.prop.test.ts), the record's token budget, models and
    settings changed between turns (each is in `thinkingPrefix` as it stands), and drops.
    Run: everystate -workers auto packages/runtime/spec/BranchObservation.tla *)

CONSTANTS
  MaxNodes, MaxResets, MaxCrashes,
  AnchorScopedRead,          \* the reader sees the branch up to its anchor, not the one it was started from
  HashRenderedObservations,  \* `thinkingPrefix` covers the records' own bytes, not the cut alone
  FreezeRun,                 \* a run's later steps, a resumed run's included, reuse its first request
  ResetEndsMemory,           \* nothing before a `reset` is read, told or observed after it
  LandOnlyUnchanged          \* an answer lands only while every turn it was read from stands as it was

Nodes == 1..MaxNodes
None == 0                  \* no turn: a root's parent, a cut before the first
Nil == [none |-> TRUE]     \* no record, no request

VARIABLES
  crashes,
  size,      \* turns made so far: 1..size, a child's id above its parent's
  parent, reset, status,
  rev,       \* a failed turn asked again in place is another turn under the same id
  record,    \* the observation kept on a turn, Nil or [covers, facts]
  signed,    \* the request a turn left with, which its reasoning is signed over
  last,      \* the last request sent for it
  saved,     \* `agent_checkpoint`, on disk: the request of a suspended turn
  run,       \* in memory, the gate's holder: Nil or [node, req, asking]
  task       \* in memory, the background reader: Nil or [anchor, covers, facts, seen]
vars == <<crashes, size, parent, reset, status, rev, record, signed, last, saved, run, task>>

Settled == {"generated", "failed"}
Range(s) == {s[i] : i \in 1..Len(s)}

RECURSIVE Chain(_)
Chain(n) == IF n = None THEN <<>> ELSE Append(Chain(parent[n]), n)
(** The turns still remembered at the end of `path`, from its last reset on. *)
Remembered(path) ==
  LET marks == {i \in 1..Len(path) : reset[path[i]]} IN
  IF ~ResetEndsMemory \/ marks = {} THEN path
  ELSE SubSeq(path, CHOOSE i \in marks : \A j \in marks : j <= i, Len(path))

(** The window's law over turns of these weights, by place: the first two are long, the rest short. *)
Ceiling == 4
Stride == 2
Weight(i) == IF i <= 2 THEN 2 ELSE 1
RECURSIVE Sum(_)
Sum(i) == IF i = 0 THEN 0 ELSE Sum(i - 1) + Weight(i)
RECURSIVE Rests(_, _, _)
Rests(i, n, mark) ==
  IF i >= n THEN {}
  ELSE IF Sum(i) >= Sum(mark) + Stride THEN {i} \cup Rests(i + 1, n, i) ELSE Rests(i + 1, n, mark)
Least(S) == CHOOSE x \in S : \A y \in S : x <= y
CutOf(n) ==
  IF Sum(n) <= Ceiling THEN 0
  ELSE LET exact == Least({i \in 1..n : Sum(n) - Sum(i) <= Ceiling})
           rests == {r \in Rests(1, n, 0) : r >= exact} IN
       IF rests # {} /\ Sum(n) - Sum(Least(rests)) >= Ceiling \div 2 THEN Least(rests) ELSE exact
Cut == [n \in 0..MaxNodes |-> CutOf(n)]

(** chat-observations.ts `observationsIn` over the retired turns: a stretch a later one read whole again is told once. *)
Told(gone) ==
  LET out == Range(gone)
      on == {i \in 1..Len(gone) : record[gone[i]] # Nil}
      later(i) == UNION {record[gone[j]].covers : j \in {k \in on : k > i}} IN
  {[at |-> gone[i], facts |-> record[gone[i]].facts] :
     i \in {k \in on : record[gone[k]].covers \subseteq out /\ ~(record[gone[k]].covers \subseteq later(k))}}

(** `chatRequest` for a turn after `up`, opening on a reset or not. *)
Request(up, opens) ==
  LET path == IF opens /\ ResetEndsMemory THEN <<>> ELSE Remembered(Chain(up))
      cut == Cut[Len(path)]
      told == Told(SubSeq(path, 1, cut))
      after == IF cut = 0 THEN None ELSE path[cut]
      kept == Range(SubSeq(path, cut + 1, Len(path)))
      prefix == [cut |-> after, told |-> IF HashRenderedObservations THEN told ELSE {}] IN
  [cut |-> after, told |-> told, kept |-> {<<n, rev[n]>> : n \in kept}, prefix |-> prefix,
   returned |-> {n \in kept : status[n] = "generated" /\ signed[n].prefix = prefix}]

(** Two long turns already told and settled, nothing of them observed: what one plain play of them leaves. *)
Trunk == 1..2
First == [cut |-> None, told |-> {}, kept |-> {}, prefix |-> [cut |-> None, told |-> {}], returned |-> {}]
Second == [First EXCEPT !.kept = {<<1, 0>>}, !.returned = {1}]
Init ==
  /\ crashes = 0
  /\ size = 2
  /\ parent = [n \in Nodes |-> IF n = 2 THEN 1 ELSE None]
  /\ reset = [n \in Nodes |-> FALSE]
  /\ status = [n \in Nodes |-> IF n \in Trunk THEN "generated" ELSE "absent"]
  /\ rev = [n \in Nodes |-> 0]
  /\ record = [n \in Nodes |-> Nil]
  /\ signed = [n \in Nodes |-> IF n = 1 THEN First ELSE IF n = 2 THEN Second ELSE Nil]
  /\ last = signed
  /\ saved = [n \in Nodes |-> Nil]
  /\ run = Nil
  /\ task = Nil

(** A new line at a branch's end, or a retry or an edit under any older turn. *)
Start(up, opens) ==
  /\ run = Nil /\ size < MaxNodes
  /\ status[up] \in Settled
  /\ opens => Cardinality({n \in Nodes : reset[n]}) < MaxResets
  /\ LET n == size + 1
         req == Request(up, opens) IN
     /\ size' = n
     /\ parent' = [parent EXCEPT ![n] = up]
     /\ reset' = [reset EXCEPT ![n] = opens]
     /\ status' = [status EXCEPT ![n] = "pending"]
     /\ signed' = [signed EXCEPT ![n] = req]
     /\ last' = [last EXCEPT ![n] = req]
     /\ run' = [node |-> n, req |-> req, asking |-> FALSE]
  /\ UNCHANGED <<crashes, rev, record, saved, task>>

(** A failed turn with nothing written and nothing after it is asked again in place, its record gone with it. *)
Retry(n) ==
  /\ run = Nil /\ status[n] = "failed" /\ rev[n] = 0
  /\ \A m \in Nodes : m <= size => parent[m] # n
  /\ LET req == Request(parent[n], reset[n]) IN
     /\ rev' = [rev EXCEPT ![n] = @ + 1]
     /\ record' = [record EXCEPT ![n] = Nil]
     /\ status' = [status EXCEPT ![n] = "pending"]
     /\ signed' = [signed EXCEPT ![n] = req]
     /\ last' = [last EXCEPT ![n] = req]
     /\ run' = [node |-> n, req |-> req, asking |-> FALSE]
  /\ UNCHANGED <<crashes, size, parent, reset, saved, task>>

(** What the next step of the turn's loop sends, held or read again. *)
Sends(n, held) == IF FreezeRun THEN held ELSE Request(parent[n], reset[n])

Step ==
  /\ run # Nil /\ ~run.asking
  /\ last' = [last EXCEPT ![run.node] = Sends(run.node, run.req)]
  /\ UNCHANGED <<crashes, size, parent, reset, status, rev, record, signed, saved, run, task>>

Suspend ==
  /\ run # Nil /\ ~run.asking
  /\ \A n \in Nodes : status[n] # "suspended"
  /\ status' = [status EXCEPT ![run.node] = "suspended"]
  /\ saved' = [saved EXCEPT ![run.node] = run.req]
  /\ run' = [run EXCEPT !.asking = TRUE]
  /\ UNCHANGED <<crashes, size, parent, reset, rev, record, signed, last, task>>

Answer ==
  /\ run # Nil /\ run.asking
  /\ status' = [status EXCEPT ![run.node] = "pending"]
  /\ saved' = [saved EXCEPT ![run.node] = Nil]
  /\ last' = [last EXCEPT ![run.node] = Sends(run.node, run.req)]
  /\ run' = [run EXCEPT !.asking = FALSE]
  /\ UNCHANGED <<crashes, size, parent, reset, rev, record, signed, task>>

(** The reader of the question went away: the turn stays suspended and the gate is free for other branches. *)
Leave ==
  /\ run # Nil /\ run.asking
  /\ run' = Nil
  /\ UNCHANGED <<crashes, size, parent, reset, status, rev, record, signed, last, saved, task>>

ColdResume(n) ==
  /\ run = Nil /\ status[n] = "suspended" /\ saved[n] # Nil
  /\ status' = [status EXCEPT ![n] = "pending"]
  /\ last' = [last EXCEPT ![n] = Sends(n, saved[n])]
  /\ run' = [node |-> n, req |-> saved[n], asking |-> FALSE]
  /\ saved' = [saved EXCEPT ![n] = Nil]
  /\ UNCHANGED <<crashes, size, parent, reset, rev, record, signed, task>>

Settle ==
  /\ run # Nil /\ ~run.asking
  /\ status' = [status EXCEPT ![run.node] = "generated"]
  /\ run' = Nil
  /\ UNCHANGED <<crashes, size, parent, reset, rev, record, signed, last, saved, task>>

(** The process dies in a run: memory goes and the turn is swept to failed. While a question is out it is `Leave`, the
    turn waiting on disk; a reader lost with no run in flight is one that never started. *)
Crash ==
  /\ crashes < MaxCrashes
  /\ crashes' = crashes + 1
  /\ run # Nil /\ ~run.asking
  /\ status' = [status EXCEPT ![run.node] = "failed"]
  /\ run' = Nil
  /\ task' = Nil
  /\ UNCHANGED <<size, parent, reset, rev, record, signed, last, saved>>

(** The oldest unread stretch on the branch at `at`: what has left the window apart, else all of it. *)
Observe(at) ==
  /\ task = Nil
  /\ LET branch == Remembered(Chain(at))
         open == {i \in 1..Len(branch) : status[branch[i]] \notin Settled}
         path == IF open = {} THEN branch ELSE SubSeq(branch, 1, Least(open) - 1)
         read == {i \in 1..Len(path) : record[path[i]] # Nil}
         from == IF read = {} THEN 1 ELSE (CHOOSE i \in read : \A j \in read : j <= i) + 1
         gone == Cut[Len(path)]
         end == IF from <= gone THEN gone ELSE Len(path)
         known == IF AnchorScopedRead THEN SubSeq(path, 1, end) ELSE branch IN
     /\ from <= end
     /\ task' = [anchor |-> path[end], covers |-> Range(SubSeq(path, from, end)),
                 facts |-> {<<n, rev[n]>> : n \in Range(known)},
                 seen |-> {<<n, rev[n]>> : n \in Range(SubSeq(path, 1, end))}]
  /\ UNCHANGED <<crashes, size, parent, reset, status, rev, record, signed, last, saved, run>>

Land ==
  /\ task # Nil
  /\ record' = IF ~LandOnlyUnchanged \/ \A f \in task.seen : rev[f[1]] = f[2]
               THEN [record EXCEPT ![task.anchor] = [covers |-> task.covers, facts |-> task.facts]]
               ELSE record
  /\ task' = Nil
  /\ UNCHANGED <<crashes, size, parent, reset, status, rev, signed, last, saved, run>>

Next ==
  \/ \E up \in 1..size, opens \in BOOLEAN : Start(up, opens)
  \/ \E n \in 1..size : Retry(n) \/ ColdResume(n)
  \/ Step \/ Suspend \/ Answer \/ Leave \/ Settle \/ Crash
  \/ \E at \in 1..size : Observe(at)
  \/ Land

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ size \in 0..MaxNodes
  /\ \A n \in Nodes :
       /\ parent[n] \in 0..size /\ (n <= size => parent[n] < n)
       /\ status[n] \in {"absent", "pending", "suspended", "generated", "failed"}
       /\ (n <= size) = (status[n] # "absent")
       /\ (status[n] = "suspended") = (saved[n] # Nil)
       /\ record[n] # Nil => n \in record[n].covers
  /\ run # Nil => status[run.node] = (IF run.asking THEN "suspended" ELSE "pending")

(** `m` stands before `n` on its own branch, with no reset between them: said of the tree, not of how a path is cut. *)
RECURSIVE Before(_, _)
Before(m, n) == ~reset[n] /\ parent[n] # None /\ (parent[n] = m \/ Before(m, parent[n]))

(** What is kept on a turn was read from it and from what stands before it, as they stand now. *)
RecordsStandOnTheirBranch ==
  \A n \in 1..size : record[n] # Nil =>
    \A f \in record[n].facts : (f[1] = n \/ Before(f[1], n)) /\ rev[f[1]] = f[2]

(** No request knows of a turn off its branch, of another life, or of one that has since been asked again. *)
NoCrossBranchOrEpochLeak ==
  \A n \in 1..size : \A q \in {signed[n], last[n]} :
    \A f \in q.kept \cup UNION {t.facts : t \in q.told} : Before(f[1], n) /\ rev[f[1]] = f[2]

(** Every request of a turn, before a suspension and after it, opens on the bytes its first one did. *)
FrozenRunPrefixImmutable == \A n \in 1..size : last[n] = signed[n]

(** Reasoning goes back only over what it was signed over: the records, the cut, and the reasoning before it. *)
ThinkingSignaturePrefixSound ==
  \A n \in 1..size : \A t \in last[n].returned :
    /\ signed[t].told = last[n].told
    /\ signed[t].cut = last[n].cut
    /\ signed[t].returned = {s \in last[n].returned : s < t}

=============================================================================
