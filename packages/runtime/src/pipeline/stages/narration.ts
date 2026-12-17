import { withLoreOffers } from "../../lore-delivery.ts"
import { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { turnDeliveries, freeze, latest, type DeliverySnapshot } from "../../context.ts"
import { openTurn, type ContextEngine } from "../../context-engine/index.ts"
import { Effect, type Schema } from "effect"
import { executeNarrate, type NarrateOutput } from "../../capabilities/narrate.ts"
import type { NarratePrompt } from "../../capabilities/prompt.ts"
import { replayPatch } from "../../state-replay.ts"
import type { Input, Opening } from "../../journal.ts"
import { setStage, type SiblingKind, type StageMap } from "../../stage-state.ts"
import type { TurnSignal } from "../signal.ts"
import * as Log from "../../log.ts"
import type { Disclosure } from "../../lore.ts"
import { expandInput } from "../../names.ts"
import { projectedStorybook } from "../../storybook.ts"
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
}
const narrated = (stages: StageMap, n: Extract<NarrateOutput, { kind: "prose" }>): StageMap =>
  n.end === "truncated" ? { ...stages, narrate: n.fault ? faulted(n.fault) : { status: "failed" } } : stages

const SIBLING = { lookup: "swipe", narrate: "reword", record: "edit" } as const
export const narrationFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  contextEngine: ContextEngine,
) => {
  const { card, compiledState, derived, layer, layerTrace, packNames, L, change, project } = scene
  const { held, chain, turnOf, commit, backoff } = story
  /** One turn up to its node: lookup and direct degrade in place (their failure is a stage outcome on the node, the turn
   *  goes on without them), narrate lands the node the moment it has prose. Nothing (undefined)
   *  when the run was stopped before any node. */
  const compose = (
    emit: Emit,
    signal: TurnSignal,
    parent: NodeId | null,
    submitted: Input,
    from: Start,
    base?: Turn,
    start?: Opening, // a new root's or passage's opening; a sibling carries its base's
    transition?: Transition,
    onLanded?: (landed: Landed) => void,
  ): Effect.Effect<Landed | undefined, TurnError> =>
    Effect.gen(function* () {
      const input = base ? submitted : expandInput(submitted, layer().names)
      if (from !== "record" && !input.text.trim() && !input.note?.trim() && !input.invoke?.length)
        return yield* new Rejected({ message: base ? `node ${base.id}: nothing to rerun` : "empty input" })
      const path = chain(parent)
      if (parent !== null && turnOf(parent).end === "over")
        return yield* new Rejected({ message: "terminal node cannot accept children" })
      const boundary = transition?.boundary ?? base?.boundary
      const here = derived.at(path)
      const opening = start ?? base?.opening
      const openPatches = opening?.patches ?? []
      const openEvents = opening?.events ?? []
      const openState: Schema.Json = openPatches.length ? replayPatch(here.state, openPatches) : here.state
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
        .pipe(bound(calls, emit, signal, { scene: { node: held.log.next, path } }))
      if (!prepared) return undefined
      deliveries = prepared.deliveries
      const { recalledNotes, recalledBodies, disclosures, stages } = prepared
      const commitBodies = recalledBodies.size ? recalledBodies : undefined
      const visibleStateText = compiledState.newsStateText(openState)
      const end: Turn["end"] = reused && base!.end === "over" && !base!.beforeOver ? "over" : "end"
      const gateEvents = [...openEvents, ...here.post]
      const sum = win?.summary
      const swapNodeId = win?.swapNodeId
      const activeMotifs =
        !boundary && echoEnabled(layer().polish?.echo) && path.at(-1)?.motifs?.length ? path.at(-1)!.motifs : undefined
      const recalledNoteBodies = recalledNotes.flatMap((n) => {
        const text = recalledBodies.get(n.bodyHash)
        return text ? [{ key: n.key, text }] : []
      })
      const activeStorybook = projectedStorybook(
        card.storybook,
        here.activeKnots(openState, gateEvents),
        pre,
        gateEvents,
        layer().names,
      )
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
      /** narrate (capabilities/narrate.ts), streamed into the draft at `target`. */
      const narrate = (target: DraftTarget) =>
        executeNarrate({ ...prompt, draft: target }).pipe(bound(calls, emit, signal))
      const nodeOf = (
        reply: Turn["reply"],
        ended: Turn["end"],
        outcomes: StageMap,
        sibling: SiblingKind | undefined,
      ): Omit<Turn, "id"> => ({
        parent,
        seed: held.log.next,
        input,
        read: disclosures,
        deliveries,
        ...(recalledNotes.length && { recalledNotes }),
        reply,
        ...(sibling && { sibling }),
        ...(base?.passage && { passage: true as const }),
        ...(base?.boundary && { boundary: true as const }),
        ...(swapNodeId !== undefined && { windowStart: swapNodeId }),
        ...transition,
        end: ended === "end" ? (transition?.end ?? end) : ended,
        ...((openPatches.length || openEvents.length) && { opening: { patches: openPatches, events: openEvents } }),
        patches: [],
        events: [],
        theaters: {},
        ...(Object.keys(outcomes).length ? { stages: outcomes } : {}),
      })
      /** The node lands, with the calls since the last filing; a passage's first node closes its parent's passage in
       *  the same atomic store write. */
      const land = (reply: Turn["reply"], ended: Turn["end"], outcomes: StageMap, sibling?: SiblingKind) =>
        Effect.uninterruptible(
          Effect.suspend(() => {
            const amendedParent =
              transition && parent !== null ? setStage(turnOf(parent), "passage", { status: "committed" }) : undefined
            const written = amendedParent
              ? Log.addWith(held.log, nodeOf(reply, ended, outcomes, sibling), [amendedParent])
              : Log.add(held.log, nodeOf(reply, ended, outcomes, sibling))
            const added = commit(emit, written, commitBodies)
            const result: Landed = { id: added.node!.id, frame }
            onLanded?.(result)
            return (
              amendedParent ? emit({ kind: "change", head: parent!, node: project(turnOf(parent!)) }) : Effect.void
            ).pipe(Effect.andThen(emit({ kind: "change", ...change(added) })), Effect.as(result))
          }),
        )
      const target: DraftTarget = { parent, input: transition ? { text: "" } : input }
      const frame: Frame = { from, input, pre }
      if (from === "record") return yield* land(base!.reply, "end", stages, "edit")
      const n = yield* narrate(target)
      if (n.kind === "none") return undefined
      return yield* land(n.parts, n.end, narrated(stages, n), base && SIBLING[from])
    })
  return compose
}
