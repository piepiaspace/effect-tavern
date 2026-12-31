import type { stageMounts } from "../../external-tools.ts"
import { externalizeInput, hydrateInput } from "../../attachment-cas.ts"
import { filled } from "../../prompt-input.ts"
import { NodeId, type ObjectId } from "../../ids.ts"
import { Rejected, toRejected } from "../../rejected.ts"
import { latest } from "../../context.ts"
import type { Boundary } from "../../card.ts"
import { openTurn, type ContextEngine } from "../../context-engine/index.ts"
import { recalledTurns } from "../../context-engine/recalled-history.ts"
import { Cause, Effect, Exit, Result, type Schema } from "effect"
import { lookupAt } from "../../capabilities/lookup.ts"
import { executeNarrate } from "../../capabilities/narrate.ts"
import type { NarratePrompt } from "../../capabilities/narrate-request.ts"
import { computeLogicAct } from "../../capabilities/world.ts"
import { actSeed } from "../../turn-fold.ts"
import { prose as proseOf, type Input, type PreTurnFact } from "../../journal.ts"
import { toldLines } from "../../projection.ts"
import type { Part } from "../../fragment.ts"
import type { ExecutionPlan, PipelinePolicy } from "../../plan.ts"
import type { LogicTrigger } from "../../session-command.ts"
import { setStage, type SiblingKind, type StageRecord } from "../../stage-state.ts"
import type { TurnSignal } from "../signal.ts"
import * as Log from "../../log.ts"
import { expandInput } from "../../names.ts"
import { projectedStorybook, type KnotId } from "../../storybook.ts"
import type { Emit } from "../events.ts"
import type { StoryLog } from "../story.ts"
import { echoEnabled } from "../motifs.ts"
import { failed, faulted } from "../../stage-state.ts"
import type { Scene, Reading, Transition } from "../scene.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import type { Turn, TurnError, DraftTarget } from "../../session.ts"

/** A new turn looks up its context. A reword starts at narration, an edit at settlement. */
type Start = "lookup" | "narrate" | "record"
interface Frame extends Reading {
  readonly from: Start
}
/** A turn's node with its prose settled: what the stages after it (polish, record, the theaters) run on. */
export interface Landed {
  readonly id: NodeId
  readonly frame: Frame
  readonly stages: ExecutionPlan["stages"]
}

/** A turn as the pipeline runs it: where it goes, how it starts (a sibling's `base` and stage), and its sources. */
export interface TurnSpec {
  readonly parent: NodeId | null
  readonly input: Input
  readonly from: Start
  readonly base?: Turn
  /** A passage's own effects: the node's pre. */
  readonly pre?: PreTurnFact
  /** Run through the card's code before the plan is read: the node's `pre.act`. */
  readonly action?: LogicTrigger
  readonly facts?: string
  /** Prose that stands as the turn's own: nothing is narrated. */
  readonly prose?: { readonly reply: readonly Part[]; readonly by: "caller" | "player" }
  /** The command's own stages. */
  readonly stages?: PipelinePolicy
  readonly transition?: Transition
}

type Here = ReturnType<Scene["derived"]["at"]>

/** What a turn froze before anything ran that a model answers: its node (already written, with what its lookup starts
 *  from), and everything its lookup and narrate read off its parent and its pre. A retry rebuilds it from the node it
 *  stands on. */
export interface Frozen {
  readonly id: NodeId
  readonly from: Start
  readonly parent: NodeId | null
  readonly path: readonly Turn[]
  readonly here: Here
  readonly input: Input
  /** The line narrate's draft shows (a passage's is empty). */
  readonly said: Input
  readonly boundary: Boundary | undefined
  readonly openState: Schema.Json
  readonly openEvents: readonly string[]
  readonly gateEvents: readonly string[]
  readonly knots: readonly KnotId[]
  readonly stages: ExecutionPlan["stages"]
}

/** A lookup that settled with nothing to report: its snapshot (deliveries, disclosures, what it recalled) is on the node. */
const LOOKED: StageRecord = { status: "committed" }

const SIBLING = { lookup: "swipe", narrate: "reword", record: "edit" } as const
export const narrationFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
  planOf: (input: {
    readonly command?: PipelinePolicy
    readonly knots: readonly KnotId[]
    readonly supplied: { readonly prose?: "caller" | "player"; readonly facts?: boolean }
  }) => Result.Result<ExecutionPlan, Rejected>,
  withExternal: ReturnType<typeof stageMounts>["withExternal"],
  /** Why the narration about to be asked for cannot be written (plans.ts). */
  unwritable: (stages: ExecutionPlan["stages"]) => Rejected | undefined,
) => {
  const { card, compiledState, logic, derived, layer, layerTrace, packNames, L, change, project } = scene
  const { held, chain, turnOf, commit, backoff } = story

  /** One write of the run's own node, put on its stream. */
  const write = (emit: Emit, next: Turn, bodies?: Parameters<typeof commit>[2]) =>
    emit({ kind: "change", ...change(commit(emit, Log.replace(held.log, next), bodies)) })

  const freeze = (o: Omit<Frozen, "gateEvents" | "knots"> & { readonly knots?: readonly KnotId[] }): Frozen => {
    const gateEvents = [...o.openEvents, ...o.here.post]
    return {
      ...o,
      gateEvents,
      knots: o.knots ?? o.here.activeKnots(o.openState, gateEvents),
    }
  }

  /** A turn up to its node, before any model is asked. Nothing is written until the action has run through the card's
   *  code on the parent's state (under the seed of the id the node will take: the log's next id, read once), the
   *  storybook's pure diverts have settled on what it did, and the plan is resolved over the knots active then: a
   *  refusal leaves no node and the log as it was. Then the node is written at once with its pre and its frozen plan:
   *  `pending` while its prose is still to come, `omitted` when the plan narrates nothing, `supplied` with the prose the
   *  command brought; a passage's first node closes its parent's passage in the same write. The write reads the Stop in
   *  the same step: a run stopped before it writes nothing (undefined). A reword or an edit is written with its original's
   *  lookup, settled: what that lookup landed, and its outcome. */
  const pend = (emit: Emit, signal: TurnSignal, spec: TurnSpec): Effect.Effect<Frozen | undefined, TurnError> =>
    Effect.gen(function* () {
      const { parent, base, from, transition } = spec
      const rawInput = base ? spec.input : expandInput(spec.input, layer.names)
      const facts = spec.facts?.trim() ? spec.facts : undefined
      const supplied = spec.prose?.reply.some((p) => p.type === "text" && p.text) ? spec.prose : undefined
      const said = filled(rawInput)
      if (from !== "record" && !said && !spec.action && facts === undefined && !supplied)
        return yield* new Rejected({
          message: base ? `node ${base.id}: nothing to rerun` : "a turn needs input, an action, facts or prose",
        })
      const attBodies = new Map<ObjectId, string>()
      const { stored: storedInput, resolved: input } = yield* Effect.try({
        try: () => externalizeInput(rawInput, attBodies, contextEngine.evidence.readNoteBodies),
        catch: toRejected,
      })
      if (parent !== null) {
        const p = turnOf(parent)
        if (p.over) return yield* new Rejected({ message: "terminal node cannot accept children" })
        if (p.proseStatus === "pending")
          return yield* new Rejected({ message: `node ${parent}: its own turn is still running` })
      }
      const id = held.log.next
      const path = chain(parent)
      const boundary = transition?.boundary ?? base?.boundary
      const here = derived.at(path)
      // the pre: the action rolled now under the seed this node draws first (a swipe rolls it again under its own), or
      // the pre the turn already established, copied whole with its seed
      const rolled = spec.action && from === "lookup"
      let fact = spec.pre ?? (rolled ? undefined : base?.pre)
      if (rolled) {
        if (!logic?.hasAct) return yield* new Rejected({ message: "card.logic.act is not declared" })
        const action = spec.action
        const seed = actSeed(id, 1)
        const out = yield* Effect.try({
          try: () => computeLogicAct(logic, compiledState, here.state, seed, action),
          catch: toRejected,
        })
        fact = {
          patches: out.patches,
          events: out.events,
          ...(out.narrative && { narrative: out.narrative }),
          act: { type: action.type, ...(action.payload !== undefined && { payload: action.payload }), seed },
        }
      }
      const openEvents = fact?.events ?? []
      // the pre as every reader folds it (derived.ts `foldIn`): one an ancestor's change no longer admits lands nothing
      const openState: Schema.Json = fact ? here.settle({ input, pre: fact }).pre : here.state
      const gateEvents = [...openEvents, ...here.post]
      const knots = here.activeKnots(openState, gateEvents)
      const planned = planOf({
        ...(spec.stages && { command: spec.stages }),
        knots,
        supplied: { ...(supplied && { prose: supplied.by }), ...(facts !== undefined && { facts: true }) },
      })
      if (Result.isFailure(planned)) return yield* planned.failure
      const plan = planned.success
      if (from === "narrate" && plan.stages.narrate === "off")
        return yield* new Rejected({ message: `node ${base!.id}: nothing to reword, its turn writes no prose` })
      const conflict = unwritable(plan.stages)
      if (conflict) return yield* conflict
      const reused = from !== "lookup"
      const opened = openTurn(here.resources(openState), here.resident(boundary), input, reused ? base : undefined)
      if ("invalid" in opened) return yield* new Rejected({ message: `${opened.invalid}: not invocable` })
      yield* emit({ kind: "plan", plan })

      const sibling: SiblingKind | undefined = base && SIBLING[from]
      const node: Omit<Turn, "id"> = {
        parent,
        seed: id,
        input: storedInput,
        ...(facts !== undefined && { facts }),
        ...(spec.stages && { commandStages: spec.stages }),
        frozenPlan: plan.stages,
        ...(fact && { pre: fact }),
        ...(fact?.act && { actCount: 1 }),
        read: [...opened.looked],
        deliveries: [...opened.deliveries],
        ...(reused && base!.recalledNotes?.length && { recalledNotes: base!.recalledNotes }),
        ...(reused && base!.externalEvidence?.length && { externalEvidence: base!.externalEvidence }),
        ...(reused && base!.recalledHistory?.length && { recalledHistory: base!.recalledHistory }),
        ...(reused &&
          base!.recalledHistorySnapshot?.length && { recalledHistorySnapshot: base!.recalledHistorySnapshot }),
        ...(reused && { stages: { lookup: base!.stages?.lookup ?? LOOKED } }),
        reply: supplied?.reply ?? [],
        ...(sibling && { sibling }),
        ...(base?.passage && { passage: true as const }),
        ...(base?.boundary && { boundary: base.boundary }),
        ...(reused && base!.over === "passage" && { over: "passage" as const }),
        ...transition,
        proseStatus: supplied ? "supplied" : plan.stages.narrate !== "off" ? "pending" : "omitted",
        theaters: {},
      }
      const frozen = freeze({
        id,
        from,
        parent,
        path,
        here,
        input,
        said: transition ? { text: "" } : storedInput,
        boundary,
        openState,
        openEvents,
        knots,
        stages: plan.stages,
      })
      return yield* Effect.uninterruptible(
        Effect.suspend(() => {
          // a Stop before this write withdraws the run whole: nothing of it is written
          if (signal.stopped()) return Effect.succeed(undefined)
          const amendedParent =
            transition && parent !== null ? setStage(turnOf(parent), "passage", { status: "committed" }) : undefined
          const written = amendedParent ? Log.addWith(held.log, node, [amendedParent]) : Log.add(held.log, node)
          if (written[1].node!.id !== id) throw new Error(`node ${id}: the log handed out ${written[1].node!.id}`)
          const added = commit(emit, written, attBodies.size ? attBodies : undefined)
          return (
            amendedParent
              ? emit({ kind: "change", head: parent!, revision: added.revision, node: project(turnOf(parent!)) })
              : Effect.void
          ).pipe(Effect.andThen(emit({ kind: "change", ...change(added) })), Effect.as(frozen))
        }),
      )
    })

  /** What the node's narration reads of its lookup. When the node says its lookup settled (`stages.lookup`), the
   *  snapshot it holds, byte for byte, with no call: a retry, a reword, an edit. Otherwise its lookup runs once, from what
   *  the node was written with, and what it landed is written onto the node at once with its outcome (`committed`, or
   *  `failed` when it degraded), before anything else is asked: a narration that fails, or a process that dies, after
   *  it leaves that snapshot for the retry. None when the run was stopped first. */
  const lookedUp = (emit: Emit, signal: TurnSignal, f: Frozen) =>
    Effect.gen(function* () {
      const { id, path, here, input, boundary, openState, stages } = f
      const cur = turnOf(id)
      if (cur.stages?.lookup) {
        const kept = cur.recalledNotes ?? []
        return {
          deliveries: cur.deliveries,
          recalledNotes: kept,
          recalledBodies: contextEngine.recalled(kept).recalledBodies,
          externalEvidence: cur.externalEvidence ?? [],
          recalledHistory: cur.recalledHistory ?? [],
          recalledHistorySnapshot: cur.recalledHistorySnapshot,
        }
      }
      // the lookup capability, on the story's handles
      const prepared = yield* lookupAt({
        engine: contextEngine,
        here,
        entries: L.entries,
        path,
        notes: here.notes(boundary),
        seed: id,
        boundary,
        recall: stages.lookup !== "off",
        execution: stages.lookup === "agent" ? "agent" : "direct",
        input,
        // what the node itself told before its prose, as the transcript will read it (the facts only while no prose of
        // its own stands for them), and the prose its command set down, the scene it already is: a swipe's or a
        // retry's node is its own, its pre and facts with it
        turnNarrative: toldLines({ before: cur.pre?.narrative, facts: cur.facts, prose: proseOf(cur) }),
        ...(cur.proseStatus === "supplied" && { turnProse: proseOf(cur) }),
        state: openState,
        events: f.openEvents,
        deliveries: cur.deliveries,
        looked: cur.read,
      }).pipe(
        bound(calls, emit, signal, { scene: { node: id, path }, ...(stages.lookup === "off" && { closed: "lookup" }) }),
      )
      if (!prepared) return undefined
      const { deliveries, recalledNotes, recalledBodies, externalEvidence, recalledHistory, disclosures } = prepared
      const recalledHistorySnapshot = recalledHistory.length ? recalledTurns(path, recalledHistory) : undefined
      const {
        recalledNotes: _notes,
        externalEvidence: _outside,
        recalledHistory: _past,
        recalledHistorySnapshot: _pastSnap,
        ...rest
      } = turnOf(id)
      const landed = setStage(
        {
          ...rest,
          read: [...disclosures],
          deliveries,
          ...(recalledNotes.length && { recalledNotes }),
          ...(externalEvidence.length && { externalEvidence }),
          ...(recalledHistory.length && { recalledHistory }),
          ...(recalledHistorySnapshot?.length && { recalledHistorySnapshot }),
        },
        "lookup",
        prepared.stages.lookup ?? LOOKED,
      )
      yield* write(emit, landed, recalledBodies.size ? recalledBodies : undefined)
      return { deliveries, recalledNotes, recalledBodies, externalEvidence, recalledHistory, recalledHistorySnapshot }
    })

  /** The written node's lookup and, when its prose is pending, its narration, each written onto the node in place.
   *  Whatever ends the run while the prose is still pending (a Stop, a failure in lookup or narrate, an interruption),
   *  the node's prose is settled on the way out: `stopped` when the player stopped it, `failed` (with the fault)
   *  otherwise. Nothing (undefined) when the prose did not settle as written: the stages after it do not run. */
  const fill = (emit: Emit, signal: TurnSignal, f: Frozen): Effect.Effect<Landed | undefined, TurnError> =>
    Effect.gen(function* () {
      const { id, path, here, input, boundary, openState, gateEvents, knots, stages } = f
      const pre = here.context(openState)
      backoff.begin(id)
      const looked = yield* lookedUp(emit, signal, f)
      if (!looked) return undefined
      const { deliveries, recalledNotes, recalledBodies, externalEvidence } = looked
      const activeIds = here.historyRange(boundary).active
      const frozenRecalled = looked.recalledHistorySnapshot ?? recalledTurns(path, looked.recalledHistory)
      const recalledHistory = frozenRecalled.filter((t) => !activeIds.has(t.nodeId))
      const frame: Frame = { from: f.from, input, pre }
      const landed: Landed = { id, frame, stages }
      if (turnOf(id).proseStatus !== "pending") return landed

      const activeMotifs =
        !boundary && echoEnabled(layer.polish?.echo) && path.at(-1)?.motifs?.length ? path.at(-1)!.motifs : undefined
      const recalledNoteBodies = recalledNotes.flatMap((n) => {
        const text = recalledBodies.get(n.bodyHash)
        return text ? [{ key: n.key, text }] : []
      })
      const activeStorybook = projectedStorybook(card.storybook, knots, pre, gateEvents, layer.names)
      const chronicle = here.chronicle(boundary).entries
      const told = toldLines({ before: turnOf(id).pre?.narrative, facts: turnOf(id).facts, prose: "" })
      const prompt: NarratePrompt = {
        card,
        compiledState,
        resolvedTrace: layerTrace,
        state: pre,
        ...(chronicle.length && { chronicle }),
        history: boundary ? [] : here.history(),
        // what the turn's own steps told before the prose, the facts its command set down with them: the prose is
        // written knowing them, and stands for the facts once it lands (projection.ts `toldLines`)
        ...(told.length && { interlude: told }),
        told: latest([...here.resident(boundary), ...deliveries]),
        ...(recalledNoteBodies.length && { recalledNotes: recalledNoteBodies }),
        ...(externalEvidence.length && { externalEvidence }),
        ...(recalledHistory.length && { recalledHistory }),
        ...(activeStorybook.length && { storybook: activeStorybook }),
        stateText: compiledState.newsStateText(openState),
        ...(activeMotifs && { motifs: activeMotifs }),
        input,
        events: gateEvents,
        packNames,
      }
      const target: DraftTarget = { parent: f.parent, input: f.said }
      /** narrate (capabilities/narrate.ts), streamed into the draft at `target`, over the path's window (derived.ts
       *  `window`); a passage's opening carries none of it. */
      const { view } = here.window()
      const window = boundary ? { budget: view.budget, cut: { tokens: 0, outside: 0 } } : view
      const n = yield* executeNarrate({
        ...prompt,
        draft: target,
        window,
        execution: stages.narrate === "agent" ? "agent" : "direct",
        ...(stages.narrate === "agent" && { view: scene.observation(path, openState, turnOf(id)) }),
      }).pipe(bound(calls, emit, signal))
      if (n.kind === "none") return undefined
      const cut =
        n.proseStatus === "truncated" ? (n.fault ? faulted(n.fault) : { status: "failed" as const }) : undefined
      yield* write(emit, { ...setStage(turnOf(id), "narrate", cut), reply: n.parts, proseStatus: n.proseStatus })
      return n.proseStatus === "stopped" ? undefined : landed
    }).pipe(
      // Only lookup can call external tools. The node owns the media its evidence names; the rest go when the run ends.
      (body) =>
        Effect.suspend(() => {
          const cur = turnOf(f.id)
          return f.stages.lookup === "agent" && !cur.stages?.lookup && cur.frozenPlan?.externalMcp?.length
            ? withExternal(body, cur.frozenPlan)
            : body
        }),
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          const cur = held.log.nodes.get(f.id)
          if (cur?.proseStatus !== "pending") return Effect.void
          const error = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : undefined
          const next: Turn = signal.stopped()
            ? { ...cur, proseStatus: "stopped" }
            : setStage(
                { ...cur, proseStatus: "failed" },
                "narrate",
                error && error._tag === "Some" ? failed(error.value) : { status: "failed" },
              )
          const written = commit(emit, Log.replace(held.log, next))
          // interrupted, nobody reads the stream any more: the store has it
          return Exit.hasInterrupts(exit) ? Effect.void : emit({ kind: "change", ...change(written) })
        }),
      ),
    )

  /** A turn: its node written, then its lookup and narration. Nothing when the run was stopped before the node. */
  const compose = (emit: Emit, signal: TurnSignal, spec: TurnSpec): Effect.Effect<Landed | undefined, TurnError> =>
    pend(emit, signal, spec).pipe(Effect.flatMap((f) => (f ? fill(emit, signal, f) : Effect.succeed(undefined))))

  /** Narrate again, in place, on a node whose prose failed or was stopped before any: on the pre it stored and the plan
   *  it froze, the story's policy closing what it closes since. The card's code is never run again, and the knots are
   *  read again from the stored pre (pure diverts). The node is `pending` again for the run, written in the same step
   *  that reads the Stop. Its lookup runs again only when the node says it never settled (`lookedUp`): what an earlier
   *  run's lookup landed is what the retry narrates from. A node turns have followed keeps what it has: a reword gives a
   *  version beside it, on the same pre. */
  const retry = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    standing: (frozen: ExecutionPlan["stages"]) => ExecutionPlan["stages"],
  ): Effect.Effect<Landed | undefined, TurnError> =>
    Effect.gen(function* () {
      const t = turnOf(nodeId)
      if (!(t.proseStatus === "failed" || (t.proseStatus === "stopped" && !proseOf(t).trim())))
        return yield* new Rejected({
          message: `node ${nodeId}: its prose stands; only prose that failed, or was stopped before any, is narrated again`,
        })
      if (Log.children(held.log, nodeId).length)
        return yield* new Rejected({ message: `node ${nodeId}: turns follow it; reword it for a version beside it` })
      if (!t.frozenPlan) return yield* new Rejected({ message: `node ${nodeId}: no frozen plan to narrate on` })
      const stages = standing(t.frozenPlan)
      if (stages.narrate === "off") return yield* new Rejected({ message: `node ${nodeId}: its plan writes no prose` })
      const conflict = unwritable(stages)
      if (conflict) return yield* conflict
      const path = chain(t.parent)
      const here = derived.at(path)
      const resolvedInput = hydrateInput(t.input, contextEngine.evidence.readNoteBodies)
      const frozen = freeze({
        id: nodeId,
        from: "lookup",
        parent: t.parent,
        path,
        here,
        input: resolvedInput,
        said: t.passage ? { text: "" } : t.input,
        boundary: t.boundary,
        openState: here.settle(t).pre,
        openEvents: t.pre?.events ?? [],
        stages,
      })
      const pending = yield* Effect.uninterruptible(
        Effect.suspend(() => {
          if (signal.stopped()) return Effect.succeed(false)
          const { polished: _, ...again } = setStage(turnOf(nodeId), "narrate", undefined)
          return write(emit, { ...again, proseStatus: "pending", reply: [] }).pipe(Effect.as(true))
        }),
      )
      return pending ? yield* fill(emit, signal, frozen) : undefined
    })

  return { pend, fill, compose, retry }
}
