import { withLoreOffers } from "../../lore-delivery.ts"
import { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import { turnDeliveries, freeze, latest, type DeliverySnapshot } from "../../context.ts"
import type { ContextEngine, StoryContextPort } from "../../context-engine/index.ts"
import { ModelError, modelError, streamed, type Message, type Model, type Usage } from "@effect-tavern/provider"
import { Effect, Stream, type Schema } from "effect"
import { replayPatch } from "../../state-replay.ts"
import type { Hat } from "../../fragment.ts"
import { textOf as proseOf, type Input, type Opening } from "../../journal.ts"
import { setStage, type SiblingKind, type StageMap } from "../../stage-state.ts"
import type { TurnSignal } from "../signal.ts"
import * as Log from "../../log.ts"
import type { Disclosure } from "../../lore.ts"
import { expandInput } from "../../names.ts"
import { projectedStorybook } from "../../storybook.ts"
import { prepareNarrate, stripTraceRawText } from "../../preview.ts"
import { type DetailedRequest } from "../../request.ts"
import type { MessageTrace, WireErrorInfo } from "../../trace.ts"
import type { Emit } from "../events.ts"
import type { StoryLog } from "../story.ts"
import { echoEnabled } from "../motifs.ts"
import { failed, type Scene, type Reading, type Transition } from "../scene.ts"
import { nameOf, failedCall, NO_USAGE, type ModelServices, type DeliveryMeta, type callsFor } from "../calls.ts"
import type { Turn, Event, TurnError, DraftTarget } from "../../session.ts"

/** The call options a narrate request's hat asks for: the delivery tool as request.ts resolved it. */
const narrativeDelivery = (hat: Hat | undefined, req: Pick<DetailedRequest, "tool">) =>
  hat?.deliver === "tool"
    ? {
        deliver: "tool" as const,
        toolChoice: hat.toolChoice,
        ...(req.tool && {
          deliverTool: { name: req.tool.name, description: req.tool.description, param: req.tool.param },
        }),
      }
    : undefined
const deliveryMeta = (
  delivery: ReturnType<typeof narrativeDelivery>,
  req: Pick<DetailedRequest, "wrap" | "cache">,
): DeliveryMeta | undefined => {
  if (!delivery && !req.cache) return undefined
  return {
    ...(delivery && {
      deliver: "tool" as const,
      ...(delivery.deliverTool && { tool: delivery.deliverTool }),
      ...(req.wrap && {
        wrap: {
          traces: stripTraceRawText(req.wrap.traces),
          sections: req.wrap.sections,
          context: req.wrap.context,
        },
      }),
    }),
    ...(req.cache && { cache: req.cache }),
  }
}

const checkDeliver = (delivery: ReturnType<typeof narrativeDelivery>, M: Model, msgs: readonly Message[]) => {
  if (!delivery) return undefined
  if (M.tools === false)
    return modelError(new Error("hat deliver: tool requires native tool calling on this connection"))
  if (msgs.at(-1)?.role === "assistant")
    return modelError(new Error("hat deliver: tool cannot end in an assistant prefill"))
  return undefined
}

const contentFilterError = (r: { text: string; rawFinishReason?: string }, model: string | undefined): ModelError => {
  const reason = r.rawFinishReason ? `content-filter (${r.rawFinishReason})` : "content-filter"
  const where = r.text.length > 0 ? `output cut off after ${r.text.length} chars` : "output blocked empty"
  const message = `narrate blocked by ${reason}: ${where}`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

const emptyReplyError = (
  r: {
    finishReason: string
    rawFinishReason?: string
    parts: readonly { type: string; text: string }[]
    reasoning?: string
  },
  model: string | undefined,
): ModelError => {
  const finish = r.rawFinishReason ? `${r.finishReason} (${r.rawFinishReason})` : r.finishReason
  const hasReasoning = r.parts.some((p) => p.type === "reasoning" && p.text.length > 0) || Boolean(r.reasoning)
  const detail = hasReasoning ? "reasoning returned with no prose" : "0 prose chars"
  const message = `empty reply from upstream (finishReason: ${finish}; ${detail})`
  return new ModelError({
    message,
    cause: new Error(message),
    fault: { code: "upstream", status: 200, ...(model && { model }), message },
  })
}

/** A new turn looks up its context. A reword starts at narration, an edit at settlement. */
type Start = "lookup" | "narrate" | "record"
interface Frame extends Reading {
  readonly from: Start
}
export interface Landed {
  readonly id: NodeId
  readonly frame: Frame
}
/** What a narration gave: prose that ended, was stopped, or was cut off upstream (`error`), or nothing (stopped before
 *  a character). A failure before any prose fails the narration itself. */
type Narrated =
  | {
      readonly kind: "prose"
      readonly parts: Turn["reply"]
      readonly end: "end" | "stopped" | "truncated"
      readonly error?: ModelError
    }
  | { readonly kind: "none" }
const narrated = (stages: StageMap, n: Extract<Narrated, { kind: "prose" }>): StageMap =>
  n.end === "truncated" ? { ...stages, narrate: n.error ? failed(n.error) : { status: "failed" } } : stages

const SIBLING = { lookup: "swipe", narrate: "reword", record: "edit" } as const
export const narrationFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  hat: ModelServices["hat"],
  contextEngine: ContextEngine,
  evidence: Pick<StoryContextPort, "readNoteBodies">,
) => {
  const { card, compiledState, derived, layer, layerTrace, packNames, L, change, project } = scene
  const { held, chain, turnOf, commit, backoff } = story
  const { resolveModel } = calls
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
      const invoked = [...new Set(input.invoke ?? [])]
      const selected = resources.filter((r) => invoked.includes(r.resourceId) && r.access.player)
      const invalid = invoked.find(
        (id) => !selected.some((r) => r.resourceId === id) && !(reused && base!.input.invoke?.includes(id)),
      )
      if (invalid !== undefined) return yield* new Rejected({ message: `${invalid}: not invocable` })
      const initial = turnDeliveries(resources, selected)
      let deliveries: DeliverySnapshot[] = reused
        ? [...base!.deliveries]
        : initial.map((r) =>
            freeze(
              r,
              resident.find((s) => s.resourceId === r.resourceId),
            ),
          )
      const looked: Disclosure[] = reused ? [...base!.read] : initial.flatMap((r) => r.disclosures)
      if (reused) {
        const added = selected.filter((r) => !r.position && !base!.input.invoke?.includes(r.resourceId))
        deliveries.push(
          ...added
            .filter((r) => !deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision))
            .map((r) =>
              freeze(
                r,
                [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
              ),
            ),
        )
        looked.push(...added.flatMap((r) => r.disclosures))
      }
      backoff.begin(held.log.next)
      const win = boundary ? undefined : here.window()
      const activeWindowIds = new Set(boundary ? [] : path.slice(win!.absolute).map((t) => t.id))
      const prepared = yield* contextEngine.prepareTurn({
        emit,
        signal,
        path,
        anchorNodeId: parent,
        nodeId: held.log.next,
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
        baseDirection: base?.direction,
        baseRecalledNotes: base?.recalledNotes,
        runGate: (before) => here.gate({ state: openState, events: openEvents, before }),
        applyOffers: (cur, offered) => withLoreOffers(cur, resident, L().entries, offered),
      })
      if (!prepared) return undefined
      deliveries = prepared.deliveries
      const { recalledNotes, disclosures, direction, stages } = prepared
      // Snapshot recalled note bodies from CAS immediately before streaming narrate so a concurrent background dream
      // rewriting/GC-ing blobs during streaming cannot trigger a note_ref FK failure when this turn lands.
      const recalledBodies = recalledNotes.length
        ? evidence.readNoteBodies(recalledNotes.map((n) => n.bodyHash))
        : undefined
      const visibleStateText = compiledState.newsStateText(openState)
      const end: Turn["end"] = reused && base!.end === "over" && !base!.beforeOver ? "over" : "end"
      const gateEvents = [...openEvents, ...here.post]
      const sum = win?.summary
      const swapNodeId = win?.swapNodeId
      /** narrate, streamed: a stop halts the stream and keeps what it wrote; a `length` finish is asked to go on once
       *  with the partial as a trailing assistant message when the connection declares `prefill`. */
      const narrate = (target: DraftTarget): Effect.Effect<Narrated, TurnError> =>
        Effect.gen(function* () {
          yield* emit({ kind: "stage", phase: "narrate", draft: target })
          // No output cap by default: the model's own limit (128k on Haiku) is the ceiling. A cap is connection config.
          const M = yield* resolveModel("narrate", emit)
          const opts = { name: "narrate", maxOutputTokens: M.maxOutputTokens, effort: M.effort }
          const model = nameOf(M.model)
          /** One request's stream: what it wrote, whether a stop cut it, how it finished, and the failure that ended it
           *  (a value here: prose written before it stands). Its call is reported however it ends. */
          const segment = (
            msgs: Message[],
            delivery: ReturnType<typeof narrativeDelivery>,
            req: Pick<DetailedRequest, "wrap" | "cache">,
            meta: { trace?: readonly MessageTrace[]; wireError?: WireErrorInfo },
            priorParts: readonly { type: "text" | "reasoning"; text: string }[] = [],
          ) =>
            Effect.gen(function* () {
              const t0 = Date.now()
              const marked = deliveryMeta(delivery, req)
              let text = ""
              let finished = false
              let reported = false
              const report = (e: Event) => Effect.suspend(() => ((reported = true), emit(e)))
              const landed = (out: unknown, usage: Usage) =>
                report({
                  kind: "call",
                  phase: "narrate",
                  msgs,
                  out,
                  usage,
                  at: t0,
                  ms: Date.now() - t0,
                  ...(model && { model }),
                  ...(meta.trace && { trace: meta.trace }),
                  ...(meta.wireError && { wireError: meta.wireError }),
                  ...marked,
                })
              const streaming = Effect.gen(function* () {
                const invalid = checkDeliver(delivery, M, msgs)
                if (invalid) return yield* Effect.fail(invalid)
                const { parts, reply } = yield* streamed(M, msgs, {
                  ...opts,
                  ...delivery,
                  ...(req.cache && { cache: req.cache }),
                })
                yield* Stream.runForEach(parts, (part) => {
                  if (part.type === "text-delta") {
                    text += part.text
                    if (part.text.length > 0 && text.trim().length > 0) signal.markProse()
                  }
                  if (part.type === "finish") finished = true
                  return part.type === "text-delta" || part.type === "reasoning-delta"
                    ? emit({ kind: "delta", part })
                    : Effect.void
                })
                return finished ? yield* reply : undefined
              })
              // a Stop cuts the call wherever it is (waiting on the upstream's first byte or mid-stream), at once: the
              // text so far is the reply (undefined: cut)
              const r = yield* Effect.result(
                Effect.raceFirst(streaming, signal.onStop.pipe(Effect.as(undefined))),
              ).pipe(
                Effect.onInterrupt(() =>
                  reported
                    ? Effect.void
                    : landed(text ? { text, status: "cancelled" } : { status: "cancelled" }, NO_USAGE),
                ),
              )
              const failing = (e: ModelError, extra: { out?: unknown; usage?: Usage }) =>
                report(failedCall("narrate", msgs, model, t0, e, { ...meta, ...marked, ...extra }))
              if (r._tag === "Failure") {
                yield* failing(r.failure, text ? { out: text } : {})
                return { parts: text ? [{ type: "text" as const, text }] : [], text, error: r.failure }
              }
              const done = r.success
              if (!done) {
                // stopped: what it wrote is its output; stopped before a word, the call says cancelled
                yield* landed(text || { status: "cancelled" }, NO_USAGE)
                return { parts: [{ type: "text" as const, text }], text, cut: true }
              }
              const extra = { out: done.text || undefined, usage: done.usage }
              if (done.finishReason === "content-filter") {
                const error = contentFilterError(done, model)
                yield* failing(error, extra)
                return { parts: done.parts, text: done.text, error }
              }
              const willResume =
                priorParts.length === 0 &&
                done.finishReason === "length" &&
                M.prefill &&
                !delivery &&
                done.text.trim().length > 0
              if (!willResume && !proseOf([...priorParts, ...done.parts]).trim()) {
                const error = emptyReplyError(done, model)
                yield* failing(error, extra)
                return { parts: done.parts, text: done.text, error }
              }
              yield* landed(done.text, done.usage)
              return { parts: done.parts, text: done.text, finishReason: done.finishReason }
            })
          const worn = M.hat === undefined ? undefined : hat?.(M.hat)
          const activeMotifs =
            !boundary && echoEnabled(layer().polish?.echo) && path.at(-1)?.motifs?.length
              ? path.at(-1)!.motifs
              : undefined
          const recalledNoteBodies =
            recalledNotes.length && recalledBodies
              ? recalledNotes.flatMap((n) => {
                  const text = recalledBodies.get(n.bodyHash)
                  return text ? [{ key: n.key, text }] : []
                })
              : []
          const activeStorybook = projectedStorybook(card.storybook, here.activeKnots(), pre, gateEvents, layer().names)
          const prep = prepareNarrate({
            card,
            resolvedTrace: layerTrace(),
            hat: worn,
            wire: {
              format: M.format,
              prefill: M.prefill,
              reasoningBack: M.reasoningBack,
              cache: M.cache,
            },
            state: pre,
            history: boundary ? [] : here.history(),
            summarized: sum !== undefined,
            told: latest([...resident, ...deliveries]),
            ...(recalledNoteBodies.length && { recalledNotes: recalledNoteBodies }),
            ...(activeStorybook.length && { storybook: activeStorybook }),
            stateText: visibleStateText,
            direction,
            ...(activeMotifs && { motifs: activeMotifs }),
            input,
            events: gateEvents,
            packNames: packNames(),
          })
          const delivery = narrativeDelivery(worn, prep)
          const trace = stripTraceRawText(prep.traces)
          const blank = (parts: Turn["reply"]) => !proseOf(parts).trim()
          const first = yield* segment(prep.messages, delivery, prep, { trace, wireError: prep.wireError })
          // the salvage: prose written stands, nothing written lands nothing
          if (first.error)
            return blank(first.parts)
              ? yield* Effect.fail(first.error)
              : { kind: "prose", parts: first.parts, end: "truncated", error: first.error }
          if (first.cut)
            return blank(first.parts) ? { kind: "none" } : { kind: "prose", parts: first.parts, end: "stopped" }
          if (first.finishReason !== "length" || !M.prefill || delivery)
            return { kind: "prose", parts: first.parts, end: "end" }
          yield* emit({ kind: "stage", phase: "narrate" }) // the same draft goes on: no target
          const second = yield* segment(
            [...prep.messages, { role: "assistant", content: first.text }],
            delivery,
            prep,
            {
              trace: [
                ...trace,
                {
                  index: prep.messages.length,
                  zone: "tail",
                  subzone: "continuation",
                  role: "assistant",
                  wiredRole: "assistant",
                  contentKind: "text",
                  chars: first.text.length,
                  spans: [],
                },
              ],
            },
            first.parts,
          ) // resume with the partial as prefix
          const parts = [...first.parts, ...second.parts]
          if (second.error) return { kind: "prose", parts, end: "truncated", error: second.error }
          return { kind: "prose", parts, end: second.cut ? "stopped" : "end" }
        })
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
        ...(direction && { direction }),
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
            const added = commit(emit, written, recalledBodies)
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
