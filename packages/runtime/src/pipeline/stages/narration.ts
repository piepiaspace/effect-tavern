import { withLoreOffers } from "../../lore-delivery.ts"
import { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { latest } from "../../context.ts"
import { openTurn, type ContextEngine } from "../../context-engine/index.ts"
import { Effect, Result, type Schema } from "effect"
import { executeNarrate, type NarrateOutput } from "../../capabilities/narrate.ts"
import type { NarratePrompt } from "../../capabilities/prompt.ts"
import { computeLogicAct } from "../../capabilities/world.ts"
import { actSeed, replayPatch } from "../../turn-fold.ts"
import type { Input, PreTurnFact } from "../../journal.ts"
import type { Part } from "../../fragment.ts"
import type { ExecutionPlan, PipelinePolicy, PipelineStage } from "../../plan.ts"
import type { LogicTrigger } from "../../session-command.ts"
import { setStage, type ProseStatus, type SiblingKind, type StageMap } from "../../stage-state.ts"
import type { TurnSignal } from "../signal.ts"
import * as Log from "../../log.ts"
import { expandInput } from "../../names.ts"
import { projectedStorybook, type KnotId } from "../../storybook.ts"
import type { Emit } from "../events.ts"
import type { StoryLog } from "../story.ts"
import { echoEnabled } from "../motifs.ts"
import { faulted, type Scene, type Reading, type Transition } from "../scene.ts"
import { bound } from "../bind.ts"
import type { callsFor } from "../calls.ts"
import type { Turn, TurnError, DraftTarget } from "../../session.ts"

/** A new turn looks up its context. A reword starts at narration, an edit at settlement. */
type Start = "lookup" | "narrate" | "record"
interface Frame extends Reading {
  readonly from: Start
}
export interface Landed {
  readonly id: NodeId
  readonly frame: Frame
  readonly plan: ExecutionPlan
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

/** `bound`'s host for work of `stage`: closed when the plan closes it (capabilities/router.ts). */
const gated = (plan: ExecutionPlan["stages"], stage: PipelineStage) => (plan[stage] ? {} : ({ closed: stage } as const))

const narrated = (stages: StageMap, n: Extract<NarrateOutput, { kind: "prose" }>): StageMap =>
  n.proseStatus === "truncated" ? { ...stages, narrate: n.fault ? faulted(n.fault) : { status: "failed" } } : stages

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
) => {
  const { card, compiledState, logic, derived, layer, layerTrace, packNames, L, change, project } = scene
  const { held, chain, turnOf, commit, backoff } = story
  /** One turn up to its node, in two phases. Before anything is written or asked: the action runs through the card's
   *  code on the parent's state, the storybook's pure diverts settle on what it did, and the plan is resolved over
   *  the knots active then; a refusal leaves no node. Then the plan runs: lookup and direct degrade in place (their
   *  failure is a stage outcome on the node, the turn goes on without them), narrate lands the node the moment it has
   *  prose, and a turn that narrates nothing lands at once, its prose supplied or none. Nothing (undefined) when the
   *  run was stopped before any node. */
  const compose = (
    emit: Emit,
    signal: TurnSignal,
    spec: TurnSpec,
    onLanded?: (landed: Landed) => void,
  ): Effect.Effect<Landed | undefined, TurnError> =>
    Effect.gen(function* () {
      const { parent, base, from, transition } = spec
      const input = base ? spec.input : expandInput(spec.input, layer().names)
      const facts = spec.facts?.trim() ? spec.facts : undefined
      const supplied = spec.prose?.reply.some((p) => p.type === "text" && p.text) ? spec.prose : undefined
      const said = !!(input.text.trim() || input.note?.trim() || input.invoke?.length)
      if (from !== "record" && !said && !spec.action && facts === undefined && !supplied)
        return yield* new Rejected({
          message: base ? `node ${base.id}: nothing to rerun` : "a turn needs input, an action, facts or prose",
        })
      const path = chain(parent)
      if (parent !== null && turnOf(parent).over)
        return yield* new Rejected({ message: "terminal node cannot accept children" })
      const boundary = transition?.boundary ?? base?.boundary
      const here = derived.at(path)
      // the pre: the action rolled now under the seed this node draws first (a swipe rolls it again under its own), or
      // the pre the turn already established, copied whole with its seed
      const rolled = spec.action && from === "lookup"
      let fact = spec.pre ?? (rolled ? undefined : base?.pre)
      if (rolled) {
        if (!logic?.hasAct) return yield* new Rejected({ message: "card.logic.act is not declared" })
        const action = spec.action
        const seed = actSeed(held.log.next, 1)
        const out = yield* Effect.try({
          try: () => computeLogicAct(logic, compiledState, here.state, seed, action),
          catch: (cause) =>
            cause instanceof Rejected
              ? cause
              : new Rejected({ message: cause instanceof Error ? cause.message : String(cause) }),
        })
        fact = {
          patches: out.patches,
          events: out.events,
          ...(out.narrative && { narrative: out.narrative }),
          act: { type: action.type, ...(action.payload !== undefined && { payload: action.payload }), seed },
        }
      }
      const openPatches = fact?.patches ?? []
      const openEvents = fact?.events ?? []
      const openState: Schema.Json = openPatches.length ? replayPatch(here.state, openPatches) : here.state
      const gateEvents = [...openEvents, ...here.post]
      const knots = here.activeKnots(openState, gateEvents)
      const planned = planOf({
        ...(spec.stages && { command: spec.stages }),
        knots,
        supplied: { ...(supplied && { prose: supplied.by }), ...(facts !== undefined && { facts: true }) },
      })
      if (Result.isFailure(planned)) return yield* planned.failure
      const plan = planned.success
      if (from === "narrate" && !plan.stages.narrate)
        return yield* new Rejected({ message: `node ${base!.id}: nothing to reword, its turn writes no prose` })
      yield* emit({ kind: "plan", plan })

      const pre = here.context(openState)
      const resources = here.resources(openState)
      const resident = here.resident(!!boundary)
      const reused = from !== "lookup"
      const opened = openTurn(resources, resident, input, reused ? base : undefined)
      if ("invalid" in opened) return yield* new Rejected({ message: `${opened.invalid}: not invocable` })
      let { deliveries } = opened
      const { looked } = opened
      backoff.begin(held.log.next)
      const win = boundary ? undefined : here.window()
      const activeWindowIds = new Set(boundary ? [] : path.slice(win!.absolute).map((t) => t.id))
      const prepared = yield* contextEngine
        .prepareTurn({
          path,
          anchorNodeId: parent,
          seed: held.log.next,
          boundary: !!boundary,
          reused,
          recall: plan.stages.lookup,
          input,
          openState,
          pre,
          resources,
          resident,
          notes: here.notes(),
          activeWindowIds,
          deliveries,
          looked,
          baseRecalledNotes: base?.recalledNotes,
          runGate: (before) => here.gate({ state: openState, events: openEvents, before }),
          applyOffers: (cur, offered) => withLoreOffers(cur, resident, L().entries, offered),
        })
        .pipe(bound(calls, emit, signal, { scene: { node: held.log.next, path }, ...gated(plan.stages, "lookup") }))
      if (!prepared) return undefined
      deliveries = prepared.deliveries
      const { recalledNotes, recalledBodies, disclosures, stages } = prepared
      const commitBodies = recalledBodies.size ? recalledBodies : undefined
      const swapNodeId = win?.swapNodeId
      const nodeOf = (
        reply: Turn["reply"],
        proseStatus: ProseStatus,
        outcomes: StageMap,
        sibling: SiblingKind | undefined,
      ): Omit<Turn, "id"> => ({
        parent,
        seed: held.log.next,
        input,
        ...(facts !== undefined && { facts }),
        ...(spec.stages && { commandStages: spec.stages }),
        frozenPlan: plan.stages,
        ...(fact && { pre: fact }),
        ...(fact?.act && { actCount: 1 }),
        read: disclosures,
        deliveries,
        ...(recalledNotes.length && { recalledNotes }),
        reply,
        ...(sibling && { sibling }),
        ...(base?.passage && { passage: true as const }),
        ...(base?.boundary && { boundary: true as const }),
        ...(swapNodeId !== undefined && { windowStart: swapNodeId }),
        ...(reused && base!.over === "passage" && { over: "passage" as const }),
        ...transition,
        proseStatus,
        theaters: {},
        ...(Object.keys(outcomes).length ? { stages: outcomes } : {}),
      })
      /** The node lands, with the calls since the last filing; a passage's first node closes its parent's passage in
       *  the same atomic store write. */
      const land = (reply: Turn["reply"], proseStatus: ProseStatus, outcomes: StageMap, sibling?: SiblingKind) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const amendedParent =
              transition && parent !== null ? setStage(turnOf(parent), "passage", { status: "committed" }) : undefined
            const written = amendedParent
              ? Log.addWith(held.log, nodeOf(reply, proseStatus, outcomes, sibling), [amendedParent])
              : Log.add(held.log, nodeOf(reply, proseStatus, outcomes, sibling))
            const id = written[1].node!.id
            const added = commit(emit, written, commitBodies)
            const result: Landed = { id, frame, plan }
            onLanded?.(result)
            return (
              amendedParent ? emit({ kind: "change", head: parent!, node: project(turnOf(parent!)) }) : Effect.void
            ).pipe(Effect.andThen(emit({ kind: "change", ...change(added) })), Effect.as(result))
          }),
        )
      const frame: Frame = { from, input, pre }
      const sibling = base && SIBLING[from]
      if (!plan.stages.narrate || from === "record")
        return yield* land(supplied?.reply ?? [], supplied ? "supplied" : "omitted", stages, sibling)

      const visibleStateText = compiledState.newsStateText(openState)
      const sum = win?.summary
      const activeMotifs =
        !boundary && echoEnabled(layer().polish?.echo) && path.at(-1)?.motifs?.length ? path.at(-1)!.motifs : undefined
      const recalledNoteBodies = recalledNotes.flatMap((n) => {
        const text = recalledBodies.get(n.bodyHash)
        return text ? [{ key: n.key, text }] : []
      })
      const activeStorybook = projectedStorybook(card.storybook, knots, pre, gateEvents, layer().names)
      const prompt: NarratePrompt = {
        card,
        resolvedTrace: layerTrace(),
        state: pre,
        history: boundary ? [] : here.history(),
        summarized: sum !== undefined,
        told: latest([...resident, ...deliveries]),
        ...(recalledNoteBodies.length && { recalledNotes: recalledNoteBodies }),
        ...(activeStorybook.length && { storybook: activeStorybook }),
        stateText: visibleStateText,
        ...(activeMotifs && { motifs: activeMotifs }),
        input,
        events: gateEvents,
        packNames: packNames(),
      }
      const target: DraftTarget = { parent, input: transition ? { text: "" } : input }
      /** narrate (capabilities/narrate.ts), streamed into the draft at `target`. */
      const n = yield* executeNarrate({ ...prompt, draft: target }).pipe(bound(calls, emit, signal))
      if (n.kind === "none") return undefined
      return yield* land(n.parts, n.proseStatus, narrated(stages, n), sibling)
    })
  return compose
}
