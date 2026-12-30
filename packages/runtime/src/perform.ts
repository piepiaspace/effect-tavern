// The story's one write (session-command.ts): every command to one stream, the turns and stage runs streaming as they
// go, every other command one `change`. The positional writes it is made of are this module's own: a caller has
// `perform` alone, so every write passes the same gate (a revision the story has moved past, a node it does not hold).
import type { JsonPatch } from "effect"
import { Stream } from "effect"
import type { NodeId } from "./ids.ts"
import { laid, shownReply, textOf, type Input, type Turn } from "./journal.ts"
import * as Log from "./log.ts"
import { expandInput } from "./names.ts"
import { emitting } from "./pipeline/events.ts"
import { unsignalled, type TurnSignal } from "./pipeline/signal.ts"
import type { pipelineFor } from "./pipeline/run.ts"
import { withoutItem } from "./pipeline/stages/media.ts"
import type { StoryLog } from "./pipeline/story.ts"
import { Rejected, toRejected } from "./rejected.ts"
import { checkRevision, StaleRevision } from "./revision.ts"
import type { LogicTrigger, SessionCommand } from "./session-command.ts"
import type { Change, Event, Events } from "./session.ts"
import type { Greeting } from "./card.ts"
import type { Transition } from "./pipeline/scene.ts"
import type { Revision } from "./revision.ts"
import { applyPatch } from "./state.ts"
import { validateSetFieldPatches } from "./capabilities/world.ts"
import { landOp } from "./state-authority.ts"

/** A fixture's write, never a caller's: an authored node laid under `parent` (a root when absent) as a greeting or a
 *  passage's opening is written (pipeline/run.ts `greet`), no model asked. It is outside the command algebra
 *  (session-command.ts), so no door decodes it; a test builds a story's past with it (support/perform.ts `laid`), and
 *  it passes the same gate as every command. */
export interface Lay {
  readonly kind: "lay"
  readonly greeting: Greeting
  readonly parent?: NodeId | null
  readonly transition?: Transition
  readonly expectedRevision?: Revision
}

/** What the writes stand on: the request's scope (session.ts), the story's log, and the notes' own writes. */
export interface Writer {
  readonly now: () => ReturnType<typeof pipelineFor> & {
    readonly moveHead: (next: Parameters<StoryLog["held"]["commit"]>[0]) => Change
  }
  readonly story: StoryLog
  readonly act: (nodeId: NodeId, action: LogicTrigger) => Change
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

export const performer = ({ now, story, act, setNote, forgetNote }: Writer) => {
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
    const { card, compiledState } = S.scene
    const i = a.greeting ?? 0
    const g = card.greetings[i] ?? (!card.greetings.length && a.note ? {} : undefined)
    if (!g) return Stream.fail(new Rejected({ message: `no greeting ${i}` }))
    // the player's own, each completed as a write that is not card.logic's (state-authority.ts) and kept so
    const mine: JsonPatch.JsonPatchOperation[] = []
    try {
      // the player's ops each on the state the greeting's and theirs before it leave
      let opened = applyPatch(compiledState.initial, g.patches ?? [])
      for (const op of a.patches ?? []) {
        const node = compiledState.resolvePointer(op.path, opened)
        if (!node?.annotations.start || node.annotations.hidden)
          return Stream.fail(new Rejected({ message: `${op.path}: not a field the player sets at the start` }))
        const next = landOp(compiledState, opened, op, "write")
        mine.push(op.op !== "remove" && next.value !== undefined ? { ...op, value: next.value } : op)
        opened = next.state
      }
      compiledState.validate(opened)
    } catch (cause) {
      return Stream.fail(toRejected(cause))
    }
    const patches = [...(g.patches ?? []), ...mine]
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
    const extra = note && S.scene.named(note)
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
    // a laid node (a greeting, a passage's opening) holds authored effects, not recorded ones:
    // its sibling is the same node with the player's prose in its place, and no call is made. Every planned turn, one
    // made of an action, facts or prose alone too, records the player's prose again.
    if (!patch.input && laid(t)) {
      const {
        id: _,
        stages: __,
        polished: ___,
        stageRevision: _rev,
        motifs: _motifs,
        noteOps: _noteOps,
        generatedMedia: _generatedMedia,
        dreamt: _dreamt,
        amendments: _amendments,
        record: _record,
        actCount: _actCount,
        over: _over,
        frozenPlan: _frozenPlan,
        ...kept
      } = t
      return once(() =>
        S.scene.change(
          held.commit(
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
      )
    }
    const reply: Turn["reply"] = patch.text !== undefined ? [{ type: "text", text: patch.text }] : shownReply(t)
    if (!textOf(reply))
      return Stream.fail(new Rejected({ message: `node ${nodeId}: no prose to keep under a revised line` }))
    return S.sibling(nodeId, "record", signal, {
      prose: { reply, by: "player" },
      ...(patch.input && { input: expandInput(patch.input, S.scene.layer.names) }),
    })
  }

  /** The player's own edit of the state on any node, checked against the shape and what card.logic alone writes on the
   *  state the node folds to now, and kept as given as its next amendment, completed again wherever it folds. Never refused because of what came after the node:
   *  the nodes after it keep what they stored and fold anew over it. */
  const setField = (nodeId: NodeId, patches: readonly JsonPatch.JsonPatchOperation[]): Change => {
    const S = now()
    let kept: JsonPatch.JsonPatch
    try {
      kept = validateSetFieldPatches(S.scene.compiledState, S.derived.at(chain(nodeId)).state, patches).patches
    } catch (cause) {
      throw toRejected(cause)
    }
    const res = S.scene.amend(nodeId, (cur) => ({
      node: { ...cur, amendments: [...(cur.amendments ?? []), { kind: "setField", patches: kept }] },
      fold: true,
    }))!
    return { invalidated: [], ...res }
  }

  /** Which take the turn reads as from here on, for the reader and for every turn after it. Only the wording moves: what
   *  the turn recorded and the nodes after it stand. */
  const showPolished = (nodeId: NodeId, shown: boolean): Change => {
    const { polished } = turnOf(nodeId)
    if (!polished) throw new Rejected({ message: `node ${nodeId}: polish left no other take of its prose` })
    return now().scene.amend(nodeId, (cur) => ({ node: { ...cur, polished: { ...polished, shown } }, fold: false }))!
  }

  /** The notes kept up to `node` on the player's ask, never over a turn whose prose is still being written. */
  const dream = (nodeId: NodeId): Events => {
    const pending = chain(nodeId).find((t) => t.proseStatus === "pending")
    if (pending) return Stream.fail(new Rejected({ message: `node ${pending.id}: its prose is still being written` }))
    return now().prepareDream(nodeId, true) ?? Stream.empty
  }

  /** What the named companion, or every one that can, makes of the node, one after another. A holder that keeps a turn
   *  going beside them runs each on its own (story-turn.ts). */
  const media = ({ node, agent, item }: Extract<SessionCommand, { kind: "media" }>): Events => {
    const S = now()
    return S.mediaAsked(node, agent, item)
      .map((id) => S.prepareMedia(node, id, { asked: true, item })!.events)
      .reduce((all, events) => Stream.concat(all, events))
  }

  /** One made item off the turn, as quiet as its making was: nothing a command is decided on moves. */
  const removeMedia = (nodeId: NodeId, itemId: string): Change => {
    const left = withoutItem(turnOf(nodeId), itemId)
    if (!left) throw new Rejected({ message: `node ${nodeId}: no made item ${itemId}` })
    return now().scene.amend(nodeId, () => ({ node: left, fold: false, quiet: true }))!
  }

  /** One command, one stream, whatever its kind. `signal`: the player's Stop and a running stage's skip
   *  (pipeline/signal.ts); none, nothing stops the run. A command that names a revision the story has moved past fails
   *  `StaleRevision` before anything runs (revision.ts); one about a node the story does not hold, `Rejected`. */
  return (a: SessionCommand | Lay, signal: TurnSignal = unsignalled()): Events =>
    Stream.suspend(() => {
      try {
        checkRevision(story.revision(), a.expectedRevision)
        const node = "node" in a ? a.node : a.kind === "advance" || a.kind === "lay" ? a.parent : undefined
        if (node != null && !held.log.nodes.has(node)) throw new Rejected({ message: "no node " + node })
        switch (a.kind) {
          case "advance":
            return advance(a, signal)
          case "greet":
            return greet(a, signal)
          case "lay":
            return once(() => now().greet(a.greeting, a.parent ?? null, a.transition))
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
          case "showPolished":
            return once(() => showPolished(a.node, a.shown))
          case "dream":
            return dream(a.node)
          case "media":
            return media(a)
          case "removeMedia":
            return once(() => removeMedia(a.node, a.itemId))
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
