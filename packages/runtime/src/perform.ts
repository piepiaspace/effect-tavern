// The story's one write (session-command.ts): every command to one stream, the turns and stage runs streaming as they
// go, every other command one `change`. The positional writes it is made of are this module's own: a caller has
// `perform` alone, so every write passes the same gate (a revision the story has moved past, a node it does not hold).
import type { JsonPatch } from "effect"
import { Stream } from "effect"
import type { NodeId } from "./ids.ts"
import { textOf, type Input, type Turn, type TurnAmendment } from "./journal.ts"
import * as Log from "./log.ts"
import { expandInput } from "./names.ts"
import { emitting } from "./pipeline/events.ts"
import { unsignalled, type TurnSignal } from "./pipeline/signal.ts"
import type { pipelineFor } from "./pipeline/run.ts"
import type { StoryLog } from "./pipeline/story.ts"
import { Rejected } from "./rejected.ts"
import { checkRevision, StaleRevision } from "./revision.ts"
import type { SessionCommand } from "./session-command.ts"
import type { Change, Event, Events } from "./session.ts"
import type { PreparedCard } from "./assembly.ts"
import { applyPatch } from "./state.ts"
import { computeLogicAct, validateSetFieldPatches } from "./capabilities/world.ts"
import { actSeed } from "./turn-fold.ts"

/** What the writes stand on: the request's scope (session.ts), the story's log, and the notes' own writes. */
export interface Writer {
  readonly now: () => ReturnType<typeof pipelineFor> & {
    readonly moveHead: (next: Parameters<StoryLog["held"]["commit"]>[0]) => Change
  }
  readonly story: StoryLog
  readonly prepared: () => PreparedCard
  readonly setNote: (id: NodeId, draft: { key: string; summary: string; body: string }) => Change
  readonly forgetNote: (id: NodeId, key: string) => Change
}

/** Runs a synchronous write, its `Rejected` the stream's failure. */
const once = (write: () => Change): Events =>
  Stream.suspend(() => {
    try {
      return Stream.succeed<Event>({ kind: "change", ...write() })
    } catch (cause) {
      if (cause instanceof Rejected) return Stream.fail(cause)
      throw cause
    }
  })
const rejected = (cause: unknown) =>
  cause instanceof Rejected ? cause : new Rejected({ message: cause instanceof Error ? cause.message : String(cause) })

export const performer = ({ now, story, prepared, setNote, forgetNote }: Writer) => {
  const { held, turnOf, rest, chain } = story

  /** The greet command: greeting `greeting` (0 by default; none on a card without greetings, when a note is given),
   *  with the player's `patches` (`start` fields only) after its own and the player's `note` after its own. A
   *  greeting with text and no note is a static root; otherwise node 0 is narrated from the note on the opened state,
   *  its text never prepended. */
  const greet = (
    a: { greeting?: number; patches?: readonly JsonPatch.JsonPatchOperation[]; note?: string },
    signal: TurnSignal,
  ): Events => {
    const S = now()
    const { card, compiledState } = S
    const i = a.greeting ?? 0
    const g = card.greetings[i] ?? (!card.greetings.length && a.note ? {} : undefined)
    if (!g) return Stream.fail(new Rejected({ message: `no greeting ${i}` }))
    for (const op of a.patches ?? []) {
      const node = compiledState.resolvePointer(op.path)
      if (!node?.annotations.start || node.annotations.hidden)
        return Stream.fail(new Rejected({ message: `${op.path}: not a field the player sets at the start` }))
    }
    const patches = [...(g.patches ?? []), ...(a.patches ?? [])]
    if (patches.length) {
      try {
        compiledState.validate(applyPatch(compiledState.initial, patches))
      } catch (cause) {
        return Stream.fail(rejected(cause))
      }
    }
    const events = g.events ?? []
    const note = [g.note?.trim() && g.note, a.note?.trim() && a.note].filter(Boolean).join("\n\n")
    if (g.text?.trim() && !note)
      return Stream.succeed<Event>({ kind: "change", ...S.greet({ ...g, ...(patches.length && { patches }) }) })
    return emitting(
      (emit) =>
        S.turn(emit, signal, {
          parent: null,
          input: { text: "", note },
          from: "lookup",
          ...((patches.length || events.length) && { pre: { patches, events } }),
        }),
      rest(),
      signal,
    )
  }

  /** A new turn: a child of `parent` (head when absent, a root when null), from its sources, the stages its plan opens. */
  const advance = (cmd: Extract<SessionCommand, { kind: "advance" }>, signal: TurnSignal): Events => {
    const S = now()
    const prose = cmd.prose?.trim() ? cmd.prose : undefined
    return emitting(
      (emit) =>
        S.turn(emit, signal, {
          parent: cmd.parent === undefined ? held.log.head : cmd.parent,
          input: cmd.input ?? { text: "" },
          from: "lookup",
          ...(cmd.action && { action: cmd.action }),
          ...(cmd.facts !== undefined && { facts: cmd.facts }),
          ...(prose !== undefined && { prose: { reply: [{ type: "text", text: prose }], by: "caller" as const } }),
          ...(cmd.stages && { stages: cmd.stages }),
        }),
      rest(),
      signal,
    )
  }

  /** The prose again over what the turn established before it; a word to the narrator joins this sibling's note. */
  const reword = (nodeId: NodeId, note: string | undefined, signal: TurnSignal): Events => {
    const turn = turnOf(nodeId)
    const S = now()
    const extra = note && S.named(note)
    return S.sibling(
      nodeId,
      "narrate",
      signal,
      extra ? { input: { ...turn.input, note: [turn.input.note, extra].filter(Boolean).join("\n") } } : undefined,
    )
  }

  /** The player's prose, or their line revised with the prose kept: a sibling settled over it from record on. */
  const edit = (nodeId: NodeId, patch: { text?: string; input?: Input }, signal: TurnSignal): Events => {
    if (patch.text === undefined && !patch.input)
      return Stream.fail(new Rejected({ message: `node ${nodeId}: nothing to edit` }))
    const S = now()
    const t = turnOf(nodeId)
    // a static node (a greeting, a passage's opening: no plan ever ran on it) holds authored effects, not recorded ones:
    // its sibling is the same node with the player's prose in its place, and no call is made. Every planned turn, one
    // made of an action, facts or prose alone too, records the player's prose again.
    if (!patch.input && !t.frozenPlan) {
      const {
        id: _,
        stages: __,
        rawProse: ___,
        stageRevision: _rev,
        motifs: _motifs,
        noteOps: _noteOps,
        dreamt: _dreamt,
        handoff: _handoff,
        amendments: _amendments,
        record: _record,
        actCount: _actCount,
        over: _over,
        frozenPlan: _frozenPlan,
        ...kept
      } = t
      return emitting(
        (emit) =>
          emit({
            kind: "change",
            ...S.change(
              story.commit(
                emit,
                Log.add(held.log, {
                  ...kept,
                  ...(t.pre?.act && { actCount: 1 }),
                  ...(_over === "passage" && { over: _over }),
                  proseStatus: "supplied",
                  theaters: {},
                  reply: [{ type: "text", text: patch.text! }],
                  sibling: "edit",
                }),
              ),
            ),
          }),
        rest(),
      )
    }
    const reply: Turn["reply"] = patch.text !== undefined ? [{ type: "text", text: patch.text }] : t.reply
    if (!textOf(reply))
      return Stream.fail(new Rejected({ message: `node ${nodeId}: no prose to keep under a revised line` }))
    return S.sibling(nodeId, "record", signal, {
      prose: { reply, by: "player" },
      ...(patch.input && { input: expandInput(patch.input, S.layer().names) }),
    })
  }

  /** The player's own edit of the state on any node, checked against the shape and what card.logic alone writes on the
   *  state the node folds to now, and kept, the change it makes, as its next amendment. Never refused because of what came after the node:
   *  the nodes after it keep what they stored and fold anew over it. */
  const setField = (nodeId: NodeId, patches: readonly JsonPatch.JsonPatchOperation[]): Change => {
    const S = now()
    let kept: JsonPatch.JsonPatch
    try {
      kept = validateSetFieldPatches(S.compiledState, S.derived.at(chain(nodeId)).state, patches)
    } catch (cause) {
      throw rejected(cause)
    }
    const res = S.amend(nodeId, (cur) => ({
      node: { ...cur, amendments: [...(cur.amendments ?? []), { kind: "setField", patches: kept }] },
      fold: true,
    }))!
    return { invalidated: [], ...res }
  }

  /** A move through the card's code on the head node, in place. */
  const act = (nodeId: NodeId, action: Extract<SessionCommand, { kind: "act" }>["action"]): Change => {
    const S = now()
    const logic = prepared().logic
    if (!logic?.hasAct) throw new Rejected({ message: "card.logic.act is not declared" })
    if (held.log.head !== nodeId) throw new Rejected({ message: "act requires the active branch head" })
    // the seed the node draws next (turn-fold.ts `actSeed`), stored with the act and never drawn again
    const actCount = (turnOf(nodeId).actCount ?? 0) + 1
    const seed = actSeed(nodeId, actCount)
    let out: ReturnType<typeof computeLogicAct>
    try {
      out = computeLogicAct(logic, S.compiledState, S.derived.at(chain(nodeId)).state, seed, action)
    } catch (cause) {
      throw rejected(cause)
    }
    const fact: TurnAmendment = {
      kind: "act",
      seed,
      type: action.type,
      ...(action.payload !== undefined && { payload: action.payload }),
      patches: out.patches,
      events: out.events,
      ...(out.narrative && { narrative: out.narrative }),
    }
    const patch = (cur: Turn) => S.closeScene({ ...cur, amendments: [...(cur.amendments ?? []), fact], actCount })
    return { invalidated: [], ...S.amend(nodeId, (cur) => ({ node: patch(cur), fold: true }))! }
  }

  /** The notes kept up to `node` on the player's ask, never over a turn whose prose is still being written. */
  const dream = (nodeId: NodeId): Events => {
    const pending = chain(nodeId).find((t) => t.proseStatus === "pending")
    if (pending) return Stream.fail(new Rejected({ message: `node ${pending.id}: its prose is still being written` }))
    return now().prepareDream(nodeId, true) ?? Stream.empty
  }

  /** One command, one stream, whatever its kind. `signal`: the player's Stop and a running stage's skip
   *  (pipeline/signal.ts); none, nothing stops the run. A command that names a revision the story has moved past fails
   *  `StaleRevision` before anything runs (revision.ts); one about a node the story does not hold, `Rejected`. */
  return (a: SessionCommand, signal: TurnSignal = unsignalled()): Events =>
    Stream.suspend(() => {
      try {
        checkRevision(story.revision(), a.expectedRevision)
        const node = "node" in a ? a.node : a.kind === "advance" ? a.parent : undefined
        if (node != null && !held.log.nodes.has(node)) throw new Rejected({ message: "no node " + node })
        switch (a.kind) {
          case "advance":
            return advance(a, signal)
          case "greet":
            return greet(a, signal)
          case "swipe":
            return now().sibling(a.node, "lookup", signal)
          case "reword":
            return reword(a.node, a.note, signal)
          case "edit":
            return edit(a.node, a, signal)
          case "runStage":
            return now().runStage(a, signal)
          case "skipStage":
            return now().skipStage(a.node, a.stage, signal)
          case "dream":
            return dream(a.node)
          case "checkout":
            return once(() => now().moveHead(Log.checkout(held.log, a.node)))
          case "drop":
            return once(() => now().moveHead(Log.drop(held.log, a.node)))
          case "setNote":
            return once(() => setNote(a.node, a))
          case "forgetNote":
            return once(() => forgetNote(a.node, a.key))
          case "setField":
            return once(() => setField(a.node, a.patches))
          case "act":
            return once(() => act(a.node, a.action))
        }
      } catch (cause) {
        if (cause instanceof Rejected || cause instanceof StaleRevision) return Stream.fail(cause)
        throw cause
      }
    })
}
