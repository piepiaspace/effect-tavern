// Pre-turn 3-tier orchestration (`prepareTurn`):
// 0ms pass-through | Fast Path A (BoundDecision) | Fast Path B (0-tool calls.obj) | Heavy Path C (run_code).
import { modelError, type Usage } from "@effect-tavern/provider"
import { Effect, Option, Schema } from "effect"
import { catalogBlock, contextLookup, latest, type Catalog, type DeliverySnapshot, type Resource } from "../context.ts"
import { HI, lookupQuestions, lookupSelect, probabilityOf } from "../decision.ts"
import { epoch } from "../history.ts"
import type { NodeId } from "../ids.ts"
import { prose as proseOf, type Input, type StageNotebook, type Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import type { callsFor, Decided } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import { resolveNotebook } from "../pipeline/notebook.ts"
import { failed } from "../pipeline/scene.ts"
import { untilStop, type TurnSignal } from "../pipeline/signal.ts"
import { directAsk, lookupAsk, tag, turnDirection } from "../request.ts"
import type { TurnError } from "../session.ts"
import type { StageKey, StageRecord } from "../stage-state.ts"
import { searchBm25 } from "./bm25.ts"
import {
  createOffstageHost,
  createRunCodeTool,
  emptyDecideUsage,
  isRunCodeCommit,
  type DecideUsageAccumulator,
} from "./host.ts"
import { shouldUseDirectCodeMode, type ContextEngineDeps } from "./shared.ts"

const DEVIATION =
  "Does the player's new input sharply redirect the story away from the previous scene, stage directions or established outline? Answer yes only for a material change of course that needs fresh direction. An ordinary continuation, pause or stylistic request is no."

const LookupOnlyOutput = Schema.Struct({ deliver: Schema.Array(Schema.String) })
const LookupWithDirectorOutput = Schema.Struct({
  deliver: Schema.Array(Schema.String),
  nextDirection: Schema.optionalKey(Schema.String),
})
const DirectionOnlyOutput = Schema.Struct({ nextDirection: Schema.optionalKey(Schema.String) })

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

const decideUsageValue = (acc: DecideUsageAccumulator): Usage => ({
  input: acc.input,
  output: acc.output,
  cacheRead: acc.cacheRead,
  cacheWrite: acc.cacheWrite,
})

const recentScenes = (path: readonly Turn[]) => {
  const scenes: { input: string; prose: string }[] = []
  for (let i = path.length - 1; i >= 0 && scenes.length < 5; i--) {
    const text = proseOf(path[i])
    if (text.trim()) scenes.push({ input: path[i].input.text, prose: text })
  }
  return scenes.reverse()
}

const bm25FallbackCatalog = (lookup: ReturnType<typeof contextLookup>, query: string, base: Catalog): string => {
  if (base.complete) return catalogBlock(base)
  const hits = query.trim() ? searchBm25(query, lookup.searchDocs(), 8) : []
  if (!hits.length) return catalogBlock(base)
  const units = lookup.units()
  const matched = hits.map(({ doc }) => {
    const u = units.find((x) => x.resourceId === doc.id)
    return {
      resourceId: doc.id,
      title: doc.title,
      ...(doc.summary && { summary: doc.summary }),
      ...(u?.resident && { resident: true as const }),
      ...(u?.sections?.length && { sections: u.sections.map((s) => ({ resourceId: s.resourceId, title: s.title })) }),
    }
  })
  return catalogBlock({ complete: false, counts: base.counts, matched })
}

export interface PrepareTurnInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  readonly boundary: boolean
  readonly reused: boolean
  readonly input: Input
  readonly openState: Schema.Json
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  readonly deliveries: DeliverySnapshot[]
  readonly looked: Disclosure[]
  readonly selectedCount: number
  readonly baseDirection?: string
  readonly runGate: (before: readonly Disclosure[]) => {
    readonly offered: readonly Disclosure[]
    readonly disclosures: readonly Disclosure[]
  }
  readonly applyOffers: (deliveries: DeliverySnapshot[], offered: readonly Disclosure[]) => DeliverySnapshot[]
}

export interface PrepareTurnResult {
  readonly deliveries: DeliverySnapshot[]
  readonly disclosures: readonly Disclosure[]
  readonly direction?: string
  readonly stages: { -readonly [K in StageKey]?: StageRecord }
}

export const makePrepareTurn = (deps: ContextEngineDeps) => {
  const { card, compiledState, named, rules, calls, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const directorSpec = card.director
  const playbook = typeof directorSpec === "object" ? named(directorSpec.playbook) : undefined
  const hasDirector = Boolean(directorSpec)

  const checkDeviation = (emit: Emit, parent: Turn, notebook: StageNotebook | undefined, input: Input) => {
    const material = [
      tag("scene", proseOf(parent)),
      playbook && tag("playbook", playbook),
      notebook && tag("notebook", JSON.stringify(notebook)),
      tag("input", [input.text, input.note].filter(Boolean).join("\n")),
    ]
      .filter(Boolean)
      .join("\n\n")
    return calls.decisionPass(
      emit,
      "direct",
      material,
      { deviation: { type: "boolean", instructions: DEVIATION } },
      (answers) => {
        const p = probabilityOf(answers.deviation)
        return { lines: [{ label: DEVIATION, p, band: [HI, HI] }], ...(p !== null && { value: p > HI }) }
      },
      { semantic: true },
    )
  }

  return (args: PrepareTurnInput): Effect.Effect<PrepareTurnResult | undefined, TurnError> =>
    Effect.gen(function* () {
      const {
        emit,
        signal,
        path,
        anchorNodeId,
        seed,
        boundary,
        reused,
        input,
        openState,
        pre,
        resources,
        resident,
        deliveries: initialDeliveries,
        looked,
        selectedCount,
        baseDirection,
        runGate,
        applyOffers,
      } = args

      let deliveries = [...initialDeliveries]
      const stages: { -readonly [K in StageKey]?: StageRecord } = {}

      if (reused) return { deliveries, disclosures: looked, direction: baseDirection, stages }

      const hasInput = Boolean(input.text || input.note || input.invoke?.length)
      const lookup = contextLookup(resources, latest([...resident, ...deliveries]))
      const visibleState = compiledState.isEmpty ? undefined : compiledState.visibleState(openState)
      const visibleStateText = visibleState !== undefined ? JSON.stringify(visibleState) : undefined
      const parent = !boundary ? path.at(-1) : undefined
      const ready = parent?.notebook?.nextDirection
      const notebook = hasDirector ? resolveNotebook(path, ready) : undefined
      const first = !parent || (!parent.notebook && parent.parent === null && !parent.input.text && !parent.input.note)

      let mergedDirection: string | undefined
      let directionSettled = !hasDirector

      if (hasInput && lookup.readable().length > 0) {
        const queryText = input.text || input.note || ""
        const scene = !boundary && path.length ? proseOf(path.at(-1)!) : ""

        const pass = (
          units: ReturnType<typeof lookup.units>,
          settles: boolean,
          semantic: boolean,
          decided: Decided,
        ) => {
          const q = lookupQuestions({ scene, input, units })
          return calls.decisionPass(
            emit,
            "lookup",
            q.state,
            q.questions,
            (answers) => {
              const s = lookupSelect(answers, units)
              const r = s.ids && lookup.read(s.ids)
              if (!r || !r.ok) return { lines: s.lines.map(({ read: _read, ...l }) => l) }
              const delivered = s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []
              return { lines: s.lines, ...(settles && { value: delivered }), delivered }
            },
            { semantic, decided },
          )
        }

        const looking = Effect.gen(function* () {
          const decider = yield* Effect.result(calls.resolveDecision("lookup", emit))
          const llm = decider._tag === "Success" && decider.success?.mode === "llm"
          const firstView = lookup.catalog(queryText)
          const units = lookup.units()
          const judged = units.filter((u) => u.judge)
          const settled =
            !llm && firstView.complete
              ? yield* pass(firstView.units, true, false, decider)
              : judged.length
                ? yield* pass(judged, judged.length === units.length, true, decider)
                : undefined
          if (settled !== undefined) return

          const view = lookup.catalog(queryText)
          const model = yield* calls.resolveModel("lookup", emit)
          const useCode = shouldUseDirectCodeMode({
            card,
            catalog: view,
            hasReadableSections: lookup.hasReadableSections(),
            model,
            hasSandbox,
          })

          if (useCode && runCodeModeEffect) {
            const decision = decider._tag === "Success" ? decider.success : undefined
            const decideUsage = emptyDecideUsage()
            const host = createOffstageHost({
              anchorNodeId,
              anchorPath: path,
              evidence,
              state: visibleState ?? {},
              derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
              notebook,
              lookup,
              decision,
              decideUsage,
            })

            let committed: { deliver: readonly string[]; nextDirection?: string } | undefined
            const tool = createRunCodeTool({
              runCodeModeEffect,
              host,
              signal,
              seed,
              maxSteps: 4,
              decideUsage,
              validateCommit: (val) => {
                if (!isRecord(val)) return { ok: false, message: "commit value must be an object" }
                const rawDeliver = val["deliver"]
                let deliver: string[] = []
                if (rawDeliver !== undefined) {
                  if (!Array.isArray(rawDeliver) || !rawDeliver.every((x) => typeof x === "string"))
                    return { ok: false, message: "`deliver` must be an array of resourceId strings" }
                  deliver = [...new Set(rawDeliver)]
                  if (deliver.length > 0) {
                    const check = lookup.peek(deliver)
                    if (!check.ok) return { ok: false, message: check.message }
                  }
                }
                const rawDir = val["nextDirection"]
                if (rawDir !== undefined && typeof rawDir !== "string")
                  return { ok: false, message: "`nextDirection` must be a string when provided" }
                committed = {
                  deliver,
                  ...(hasDirector && typeof rawDir === "string" && rawDir.trim()
                    ? { nextDirection: rawDir.trim() }
                    : {}),
                }
                return { ok: true, value: committed }
              },
            })

            const outcome = yield* calls.native(
              emit,
              "lookup",
              calls.ask(
                pre,
                input,
                lookupAsk({
                  context: latest([...resident, ...deliveries, ...lookup.delivered]).map(lookup.told),
                  state: visibleStateText,
                  derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
                  notebook,
                  playbook,
                  rules: hasDirector ? rules() : undefined,
                  hasDirector,
                  codeMode: true,
                  catalog: catalogBlock(view),
                }),
              ),
              {
                tools: { run_code: tool },
                completion: { tool: "run_code", when: isRunCodeCommit },
                budget: { maxSteps: 4, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
                call: { name: "lookup" },
              },
              { extraUsage: () => decideUsageValue(decideUsage), resolved: model },
            )
            if (outcome.status === "completed" && committed) {
              if (committed.deliver.length) {
                const res = lookup.read(committed.deliver)
                if (!res.ok) return yield* modelError(new Error(res.message))
              }
              if (hasDirector) {
                mergedDirection = committed.nextDirection ?? ready
                directionSettled = true
              }
            }
            return
          }

          // Fast Path B: single 0-tool calls.obj (omit nextDirection physically when !hasDirector)
          const wantDirection = hasDirector && (first || selectedCount > 0 || ready === undefined)
          const outSchema = wantDirection ? LookupWithDirectorOutput : LookupOnlyOutput
          const result = (yield* calls.obj(
            emit,
            "lookup",
            outSchema,
            calls.ask(
              pre,
              input,
              lookupAsk({
                context: latest([...resident, ...deliveries, ...lookup.delivered]).map(lookup.told),
                state: visibleStateText,
                derived: wantDirection ? (pre.derived as Readonly<Record<string, unknown>> | undefined) : undefined,
                notebook: wantDirection ? notebook : undefined,
                playbook: wantDirection ? playbook : undefined,
                rules: wantDirection ? rules() : undefined,
                hasDirector: wantDirection,
                catalog: bm25FallbackCatalog(lookup, queryText, view),
              }),
            ),
            { resolved: model },
          )) as { deliver?: readonly string[]; nextDirection?: string }
          const validIds = (result.deliver ?? []).filter((id) => lookup.peek([id]).ok)
          if (validIds.length) lookup.read(validIds)
          if (wantDirection) {
            mergedDirection = result.nextDirection?.trim() || undefined
            directionSettled = true
          }
        })

        const done = yield* untilStop(signal, Effect.result(looking))
        if (Option.isNone(done)) return undefined
        if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)
        deliveries.push(...lookup.delivered)
        looked.push(...lookup.disclosures)
      }

      const gate = runGate(looked)
      const disclosures = gate.disclosures
      deliveries = applyOffers(deliveries, gate.offered)

      let finalDirection = ready
      if (hasDirector && !directionSettled) {
        const freshContext = selectedCount > 0 || lookup.delivered.length > 0 || gate.offered.length > 0
        const directing = Effect.gen(function* () {
          if (!first && !freshContext && parent) {
            const deviated = yield* checkDeviation(emit, parent, notebook, input)
            if (!deviated) return ready
          }
          const model = yield* calls.resolveModel("direct", emit)
          const useCode = shouldUseDirectCodeMode({
            card,
            hasReadableSections: lookup.hasReadableSections(),
            model,
            hasSandbox,
          })
          if (useCode && runCodeModeEffect) {
            const decider = yield* Effect.result(calls.resolveDecision("direct", emit))
            const decision = decider._tag === "Success" ? decider.success : undefined
            const decideUsage = emptyDecideUsage()
            const host = createOffstageHost({
              anchorNodeId,
              anchorPath: path,
              evidence,
              state: visibleState ?? {},
              derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
              notebook,
              lookup,
              decision,
              decideUsage,
            })
            let committedDir: string | undefined
            const tool = createRunCodeTool({
              runCodeModeEffect,
              host,
              signal,
              seed,
              maxSteps: 4,
              decideUsage,
              validateCommit: (val) => {
                if (!isRecord(val)) return { ok: false, message: "commit value must be an object" }
                if (val["nextDirection"] !== undefined && typeof val["nextDirection"] !== "string")
                  return { ok: false, message: "`nextDirection` must be a string when provided" }
                committedDir =
                  typeof val["nextDirection"] === "string" ? val["nextDirection"].trim() || undefined : undefined
                return { ok: true, value: { nextDirection: committedDir } }
              },
            })
            const outcome = yield* calls.native(
              emit,
              "direct",
              calls.ask(
                pre,
                input,
                directAsk({
                  codeMode: true,
                  playbook,
                  rules: rules(),
                  history: boundary ? [] : recentScenes(epoch(path)),
                  state: visibleState ?? {},
                  derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
                  notebook,
                  recalled: deliveries.map((d) => d.text),
                }),
              ),
              {
                tools: { run_code: tool },
                completion: { tool: "run_code", when: isRunCodeCommit },
                budget: { maxSteps: 4, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
                call: { name: "direct" },
              },
              { extraUsage: () => decideUsageValue(decideUsage), resolved: model },
            )
            return outcome.status === "completed" ? committedDir : ready
          }

          const result = yield* calls.obj(
            emit,
            "direct",
            DirectionOnlyOutput,
            calls.ask(
              pre,
              input,
              directAsk({
                playbook,
                rules: rules(),
                history: boundary ? [] : recentScenes(epoch(path)),
                state: visibleState ?? {},
                derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
                notebook,
                recalled: deliveries.map((d) => d.text),
              }),
            ),
            { resolved: model },
          )
          return result.nextDirection?.trim() || undefined
        })
        const directed = yield* untilStop(signal, Effect.result(directing))
        if (Option.isNone(directed)) return undefined
        if (directed.value._tag === "Failure") stages.direct = failed(directed.value.failure)
        finalDirection = directed.value._tag === "Success" ? directed.value.success : ready
      } else if (hasDirector && directionSettled) {
        finalDirection = mergedDirection
      }

      return {
        deliveries,
        disclosures,
        direction: turnDirection(finalDirection, input.note),
        stages,
      }
    })
}
