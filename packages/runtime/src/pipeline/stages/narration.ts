import { NodeId } from "../../ids.ts"
import { Rejected } from "../../rejected.ts"
import {
  catalogBlock,
  fedResources,
  contextLookup,
  turnDeliveries,
  freeze,
  latest,
  loreResource,
  uniqueDeliveries,
  type DeliverySnapshot,
  type Unit,
} from "../../context.ts"
import { ModelError, modelError, streamed, type Message, type Model, type Usage } from "@effect-tavern/provider"
import { Effect, Option, Schema, Stream } from "effect"
import { Effect_, type Beat } from "../../card.ts"
import type { Hat } from "../../fragment.ts"
import { textOf as proseOf, type Brief, type Input } from "../../journal.ts"
import type { SiblingKind, StageKey, StageMap, StageRecord } from "../../stage-state.ts"
import { untilStop, type TurnSignal } from "../signal.ts"
import * as Log from "../../log.ts"
import type { Disclosure } from "../../lore.ts"
import { expandInput } from "../../names.ts"
import { prepareNarrate, stripTraceRawText } from "../../preview.ts"
import type { DetailedRequest, Told } from "../../request.ts"
import type { MessageTrace, WireErrorInfo } from "../../trace.ts"
import { decideQuestions, decideSelect, lookupQuestions, lookupSelect } from "../../decision.ts"
import type { Emit } from "../events.ts"
import type { StoryLog } from "../story.ts"
import { failed, type Scene, type Reading, type Transition } from "../scene.ts"
import {
  nameOf,
  failedCall,
  NO_USAGE,
  type Decided,
  type ModelServices,
  type DeliveryMeta,
  type callsFor,
} from "../calls.ts"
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
  req: Pick<DetailedRequest, "wrap">,
): DeliveryMeta | undefined =>
  delivery && {
    deliver: "tool",
    ...(delivery.deliverTool && { tool: delivery.deliverTool }),
    ...(req.wrap && {
      wrap: {
        traces: stripTraceRawText(req.wrap.traces),
        sections: req.wrap.sections,
        context: req.wrap.context,
      },
    }),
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

const BriefOf = (open: readonly string[]) =>
  Schema.Struct({
    must: Schema.Array(Schema.Literals(open)),
    may: Schema.Array(Schema.Literals(open)),
    tone: Schema.String,
  })
/** What a turn decided before its prose, kept for the stages after it: check reads the open reveals, the brief and the
 *  guard lines against the same state the narrator was given, and the rewrite narrates again over all of it. */
interface Frame extends Reading {
  readonly from: "lookup" | "narrate" | "check"
  /** Where the prose streams: under the turn's parent, with its line (a passage's has none). */
  readonly target: DraftTarget
  /** The narrator over this frame (with a check's correction: the pipeline's rewrite). */
  readonly narrate: (target: DraftTarget, correction?: string) => Effect.Effect<Narrated, TurnError>
  /** A node of this frame landed with `reply`, a new version (a rewrite) when `sibling` says so. */
  readonly land: (
    reply: Turn["reply"],
    end: Turn["end"],
    stages: StageMap,
    sibling?: SiblingKind,
  ) => Effect.Effect<NodeId>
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
export const narrated = (stages: StageMap, n: Extract<Narrated, { kind: "prose" }>): StageMap =>
  n.end === "truncated" ? { ...stages, narrate: n.error ? failed(n.error) : { status: "failed" } } : stages

/** `from` is where a sibling starts: lookup (a swipe), narrate (a reword: lookup, beats and brief kept from `base`),
 *  check (an edit: the player's prose stands in for the narrator's, landed at once, check and record run over it). */
const SIBLING = { lookup: "swipe", narrate: "reword", check: "edit" } as const
export const narrationFor = (
  scene: Scene,
  story: StoryLog,
  calls: ReturnType<typeof callsFor>,
  hat: ModelServices["hat"],
) => {
  const { card, rpg, derived, layer, layerTrace, packNames, L, products, change, passageDone, passageView, sight } =
    scene
  const { held, chain, turnOf, commit, nextSeed } = story
  const { ask, resolveModel, resolveDecision, obj, native, decisionPass } = calls
  /** One turn up to its node: lookup and direct degrade in place (their failure is a stage outcome on the node, the turn
   *  goes on without them), decide fails the turn, narrate lands the node the moment it has prose. Nothing (undefined)
   *  when the run was stopped before any node. */
  const compose = (
    emit: Emit,
    signal: TurnSignal,
    parent: NodeId | null,
    submitted: Input,
    from: "lookup" | "narrate" | "check",
    base?: Turn,
    start?: readonly (typeof Effect_.Type)[], // a new root's opening (a dynamic greet); a sibling carries its base's
    transition?: Transition,
  ): Effect.Effect<Landed | undefined, TurnError> =>
    Effect.gen(function* () {
      const input = base ? submitted : expandInput(submitted, layer().names)
      // no line, no note, and no manual invocation: nothing to run the narrator from (an act of nothing, or a sibling
      // of an opening; an edit of the prose alone starts at check and needs none)
      if (from !== "check" && !input.text.trim() && !input.note?.trim() && !input.invoke?.length)
        return yield* new Rejected({ message: base ? `node ${base.id}: nothing to rerun` : "empty input" })
      const path = chain(parent)
      // nothing a stage left on the line holds a turn back: a failed record or passage is the node's own outcome, and
      // a failed passage is simply passed by once its node has a child
      if (parent !== null && turnOf(parent).end === "over")
        return yield* new Rejected({ message: "terminal node cannot accept children" })
      const seed = transition ?? base?.passageSeed
      const viewPath = seed ? passageView(path, { ...seed, boundary: transition?.boundary ?? base?.boundary }) : path
      const here = derived.at(viewPath)
      // a root's opening settles first, as the fold does (derived.ts `settleFresh`); its events reach this turn's gate
      const opening = start ?? base?.opening
      const { tx, o, fold } = (seed ? derived.at(path) : here).open(
        opening,
        seed && { products: seed.products ?? {}, changes: seed.changes ?? [] },
      )
      const opened = here.context(o.s, tx.world)
      const s0 = o.s
      const resources = here.resources(o.s, tx.world)
      const resident = here.resident()
      const current = fedResources(resources, products()).map((r) => freeze(r))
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
      // An edit keeps its original context, but newly selected player tools still need a frozen delivery.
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
      // the pre stages' outcomes: lookup and direct are keyed only when they degraded
      const stages: { -readonly [K in StageKey]?: StageRecord } = {}
      const hasInput = !!(input.text || input.note || input.invoke?.length)
      const lookup = contextLookup(resources, latest([...resident, ...current, ...deliveries]))
      if (!reused && hasInput && lookup.readable().length) {
        // One catalog view per turn (#168), two exclusive readers: a complete one goes to a native decision model when
        // there is one, and its answer settles lookup alone (an entry's `judge`, #314, asked in place of its title). On
        // an llm decision model or an incomplete view, the unread entries with a `judge` go to the decision model
        // alone first: what it surfaces is read, and it settles lookup when they are all there is to read. Anything
        // else (no decision model, a failed or blocked call, an answer with no probability, entries left unasked) runs
        // the LLM loop with the view, taken after those reads, in its first request.
        const scene = path.length ? proseOf(path.at(-1)!.reply) : ""
        const pass = (units: readonly Unit[], settles: boolean, semantic: boolean, decided: Decided) => {
          const q = lookupQuestions({ scene, input, units })
          return decisionPass(
            emit,
            "lookup",
            q.state,
            q.questions,
            (answers) => {
              const s = lookupSelect(answers, units)
              const r = s.ids && lookup.read(s.ids) // read_context's own delivery: freeze, held, disclosures
              if (!r || !r.ok) return { lines: s.lines.map(({ read: _read, ...l }) => l) } // nothing was delivered
              const delivered = s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []
              return { lines: s.lines, ...(settles && { value: delivered }), delivered }
            },
            { semantic, decided },
          )
        }
        const looking = Effect.gen(function* () {
          const decider = yield* Effect.result(resolveDecision("lookup", emit))
          const llm = decider._tag === "Success" && decider.success?.mode === "llm"
          const first = lookup.catalog(input.text || input.note || "")
          const units = lookup.units()
          const judged = units.filter((u) => u.judge)
          const settled =
            !llm && first.complete
              ? yield* pass(first.units, true, false, decider)
              : judged.length
                ? yield* pass(judged, judged.length === units.length, true, decider)
                : undefined
          if (settled !== undefined) return
          const view = lookup.catalog(input.text || input.note || "")
          yield* native(
            emit,
            "lookup",
            ask(opened, input, {
              stage: "lookup",
              ledger: here.ledger(),
              // lookup's own reading: an entry's unread sections listed under it; narrate's `told` stays bare
              context: latest([...resident, ...deliveries, ...lookup.delivered]).map(lookup.told),
              current: here.known(false, tx.world).current,
              catalog: catalogBlock(view),
            }),
            {
              tools: lookup.tools,
              completion: { text: true },
              budget: { maxSteps: 5, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
              call: { name: "lookup" },
            },
          )
        })
        const done = yield* untilStop(signal, Effect.result(looking))
        if (Option.isNone(done)) return undefined
        // lookup degrades: what its tools read before it failed stays delivered, the turn goes on without the rest
        if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)
        deliveries.push(...lookup.delivered)
        looked.push(...lookup.disclosures)
      }
      // decide → settle: one beat at most, the input's one action. decide does not degrade: a turn whose action went
      // unjudged is not narrated (its failure fails the turn, nothing is written, the line goes back to its box)
      const beats: Beat[] = from !== "lookup" ? [...base!.beats] : []
      let end: Turn["end"] = from !== "lookup" && base!.end === "over" && !base!.beforeOver ? "over" : "end"
      if (hasInput && card.rules.actions.length && from === "lookup") {
        if (rpg.over(s0, opened)) end = "over"
        else {
          // a native decision model may settle it in one call (decision.ts `decideSelect`); the decide LLM otherwise
          const menu = rpg.offered(s0, opened)
          const q = decideQuestions({
            scene: path.length ? proseOf(path.at(-1)!.reply) : "",
            state: JSON.stringify(s0),
            input,
            menu,
          })
          const d = yield* untilStop(
            signal,
            Effect.gen(function* () {
              // nothing available: `end` is the only answer, asked of no one
              if (!menu.length) return { next: "end" }
              const fast = yield* decisionPass(emit, "decide", q.state, q.questions, (answers) =>
                decideSelect(answers, menu),
              )
              if (fast) return fast
              return yield* obj(
                emit,
                "decide",
                rpg.decideSchema(s0, opened),
                ask(opened, input, {
                  stage: "decide",
                  ledger: here.ledger(),
                  state: JSON.stringify(s0),
                  menu: rpg.menu(s0, opened),
                }),
              )
            }),
          )
          if (Option.isNone(d)) return undefined
          if (d.value.next !== "end")
            beats.push({ next: d.value.next, chance: (d.value as { chance?: number }).chance, seed: nextSeed() })
        }
      }
      const { s: s1, events } = fold(beats)
      const pre = here.context(s1, tx.world)
      // gate: after settlement, on this turn's beat events plus what the turn before emitted after its own gate
      // (derived.ts `gate`). Director only if the card has one and something is open.
      const gateEvents = [...o.events, ...events, ...derived.at(path).post]
      const gate = here.gate({
        state: s1,
        world: tx.world,
        events: [...o.events, ...events],
        before: looked,
      })
      const disclosures = reused ? base!.read : gate.disclosures
      const open = reused ? base!.opportunities : gate.open.map((d) => ({ ...d, text: here.text(d) }))
      const told = (ds: readonly (Disclosure & { text: string })[]): Told[] => ds.map(({ id, text }) => ({ id, text }))
      const seen = sight(open)
      const { guard, openIds } = seen
      let brief: Brief = { must: [], may: openIds }
      if (from !== "lookup") brief = base!.brief
      else if (card.director && open.length) {
        const directed = yield* untilStop(
          signal,
          Effect.result(
            obj(
              emit,
              "direct",
              BriefOf(openIds),
              ask(pre, input, {
                stage: "direct",
                ledger: here.ledger(),
                rules: guard,
                open: told(open),
                events: gateEvents,
              }),
            ),
          ),
        )
        if (Option.isNone(directed)) return undefined
        // direct degrades: the default brief (nothing a MUST, everything open a MAY)
        if (directed.value._tag === "Success") brief = directed.value.success
        else stages.direct = failed(directed.value.failure)
      }
      if (!reused) {
        // Freeze gate deliveries before the model runs. Reword/check reuse these exact bytes,
        // even if a card or pack changes after this turn.
        const revealed = [...disclosures, ...open.filter((d) => brief.must.includes(d.id) || brief.may.includes(d.id))]
        for (const id of new Set(revealed.map((d) => d.id))) {
          const e = L().entries.find((e) => e.id === id)!
          const depth = Math.max(...revealed.filter((d) => d.id === id).map((d) => d.layer))
          const r = loreResource(e, depth)
          if (deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision)) continue
          deliveries.push(
            freeze(
              r,
              [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
            ),
          )
        }
        deliveries = uniqueDeliveries(deliveries)
      }
      const fed = here.known(false, pre.world)
      const transcript = seed ? derived.at(path) : here
      const sum = transcript.summary()
      /** narrate, streamed: a stop halts the stream and keeps what it wrote; a `length` finish is asked to go on once
       *  with the partial as a trailing assistant message when the connection declares `prefill`. */
      const narrate = (target: DraftTarget, correction?: string): Effect.Effect<Narrated, TurnError> =>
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
            req: Pick<DetailedRequest, "wrap">,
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
                const { parts, reply } = yield* streamed(M, msgs, { ...opts, ...delivery })
                yield* Stream.runForEach(parts, (part) => {
                  if (part.type === "text-delta") text += part.text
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
          const prep = prepareNarrate({
            card,
            resolvedTrace: layerTrace(),
            hat: worn,
            wire: {
              format: M.format,
              prefill: M.prefill,
              reasoningBack: M.reasoningBack,
              ttl: M.ttl,
            },
            state: pre,
            history: transition?.boundary ? [] : transcript.history(),
            summarized: sum !== undefined,
            told: latest([...resident, ...deliveries]),
            known: transition?.boundary ? fed.known : undefined,
            outcome: events,
            current: fed.current,
            must: open.filter((d) => brief.must.includes(d.id)),
            may: open.filter((d) => brief.may.includes(d.id)),
            tone: brief.tone,
            input,
            correction,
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
        input,
        read: disclosures,
        deliveries,
        opportunities: open,
        beats,
        recordTargets: scene.recordTargets(s1, pre),
        answers: {},
        brief,
        reply,
        fired: [],
        violated: [],
        ...(opening && { opening }),
        ...(sibling && { sibling }),
        ...(base?.passage && { passage: true as const }),
        ...(base?.boundary && { boundary: true as const }),
        ...transition,
        end: ended === "end" ? (transition?.end ?? end) : ended,
        ...(seed && { passageSeed: { products: seed.products ?? {}, changes: seed.changes ?? [] } }),
        changes: [],
        products: seed?.products ?? {},
        ...(Object.keys(outcomes).length ? { stages: outcomes } : {}),
      })
      /** The node lands, with the calls since the last filing; a passage's first node closes its parent's passage in
       *  the same synchronous step (a rewrite of it does not again). */
      const land = (reply: Turn["reply"], ended: Turn["end"], outcomes: StageMap, sibling?: SiblingKind) =>
        Effect.suspend(() => {
          const closed = transition && parent !== null && sibling !== "rewrite" ? passageDone(parent) : undefined
          const added = commit(emit, Log.add(held.log, nodeOf(reply, ended, outcomes, sibling)))
          return (closed ? emit({ kind: "change", ...change(closed) }) : Effect.void).pipe(
            Effect.andThen(emit({ kind: "change", ...change(added) })),
            Effect.as(added.node!.id),
          )
        })
      const target: DraftTarget = { parent, input: transition ? { text: "" } : input }
      const frame: Frame = { from, input, pre, ...seen, brief, target, narrate, land }
      if (from === "check") return { id: yield* land(base!.reply, "end", stages, "edit"), frame }
      const n = yield* narrate(target)
      if (n.kind === "none") return undefined
      return { id: yield* land(n.parts, n.end, narrated(stages, n), base && SIBLING[from]), frame }
    })
  return compose
}
