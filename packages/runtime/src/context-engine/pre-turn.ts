// Unified pre-turn decision funnel (`prepareTurn`):
// 1. 0-LLM pre-checks (BoundDecision lookup + gate offers) -> needLookup
// 2. 0ms pass-through when !needLookup
// 3. At most ONE LLM call (Fast Path B `calls.obj` or Heavy Path C `run_code`) choosing what to deliver
// Nothing here writes a direction: the player's line and note lead the turn, and off-stage material is reference.
import { modelError } from "@effect-tavern/provider"
import { Effect, Option, Schema } from "effect"
import { catalogBlock, contextLookup, latest, type DeliverySnapshot, type Resource } from "../context.ts"
import { lookupQuestions, lookupSelect } from "../decision.ts"
import { epoch } from "../history.ts"
import type { NodeId } from "../ids.ts"
import { prose as proseOf, type Input, type Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import type { callsFor, Decided } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import { failed } from "../pipeline/scene.ts"
import { untilStop, type TurnSignal } from "../pipeline/signal.ts"
import { lookupAsk, turnDirection } from "../request.ts"
import type { TurnError } from "../session.ts"
import type { StageKey, StageRecord } from "../stage-state.ts"
import { noteDirectory } from "./notes-host.ts"
import type { Notes } from "./notes.ts"
import { sandboxSessionFor } from "./sandbox-session.ts"
import { isRecord, recentScenes, shouldUseLookupCodeMode, type ContextEngineDeps } from "./shared.ts"

const LookupOutput = Schema.Struct({ deliver: Schema.Array(Schema.String) })

export interface PrepareTurnInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  /** The id this turn's node will have. */
  readonly nodeId: NodeId
  readonly seed: number
  readonly boundary: boolean
  readonly reused: boolean
  readonly input: Input
  readonly openState: Schema.Json
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  /** The notes in force on `path`. */
  readonly notes: Notes
  readonly deliveries: DeliverySnapshot[]
  readonly looked: Disclosure[]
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
  const { compiledState, calls, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const sandbox = runCodeModeEffect && sandboxSessionFor({ calls, evidence, runCodeModeEffect })

  return (args: PrepareTurnInput): Effect.Effect<PrepareTurnResult | undefined, TurnError> =>
    Effect.gen(function* () {
      const {
        emit,
        signal,
        path,
        anchorNodeId,
        nodeId,
        seed,
        boundary,
        reused,
        input,
        openState,
        pre,
        resources,
        resident,
        notes,
        deliveries: initialDeliveries,
        looked,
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
      const visibleStateText = compiledState.newsStateText(openState)
      const queryText = input.text || input.note || ""

      // ── Phase 1: 0-LLM pre-checks (BoundDecision lookup + gate offers) ──
      let decider: Decided | undefined
      let needLookup = false
      let judgesEvaluated = false
      let decisionFailed = false
      if (hasInput && lookup.readable().length > 0) {
        const scene = !boundary && path.length ? proseOf(path.at(-1)!) : ""
        const pass = (units: ReturnType<typeof lookup.units>, settles: boolean, semantic: boolean, d: Decided) => {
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
              judgesEvaluated = true
              const delivered = s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []
              return {
                lines: s.lines,
                ...(settles &&
                  !(hasSandbox && r.value.some((item) => "sections" in item && item.sections?.length)) && {
                    value: delivered,
                  }),
                delivered,
              }
            },
            {
              semantic,
              decided: d,
              fullText: scene ? { node: nodeId, path } : undefined,
              onError: () => {
                decisionFailed = true
              },
            },
          )
        }
        const preLookup = Effect.gen(function* () {
          decider = yield* Effect.result(calls.resolveDecision("lookup", emit))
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
          return settled === undefined
        })
        const done = yield* untilStop(signal, Effect.result(preLookup))
        if (Option.isNone(done)) return undefined
        if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)
        else needLookup = done.value.success
        if (lookup.delivered.length) {
          deliveries.push(...lookup.delivered)
          looked.push(...lookup.disclosures)
        }
      }

      // Pure gate preview; actual `applyOffers` runs after lookup so layer-1 deliveries always precede layer-2 offers.
      const preGate = runGate(looked)
      const direction = turnDirection(undefined, input.note)

      // ── Phase 2: 0ms zero-call pass-through ──
      if (!needLookup) {
        deliveries = applyOffers(deliveries, preGate.offered)
        return { deliveries, disclosures: preGate.disclosures, direction, stages }
      }

      // ── Phase 3: one LLM call choosing what to deliver ──
      const history = boundary ? [] : recentScenes(epoch(path)).slice(-1)
      const directory = noteDirectory(notes)

      const llmStep = Effect.gen(function* () {
        const includeJudge = !judgesEvaluated
        const view = lookup.catalog(queryText, { includeJudge })
        const model = yield* calls.resolveModel("lookup", emit)
        const useCode = shouldUseLookupCodeMode({ catalog: view, model, hasSandbox })
        const askDoc = lookupAsk({
          context: latest([...resident, ...deliveries]).map(lookup.told),
          state: visibleStateText,
          derived: useCode ? (pre.derived as Readonly<Record<string, unknown>> | undefined) : undefined,
          history,
          ...(useCode && { codeMode: true }),
          notes: directory,
          catalog: catalogBlock(view, { includeJudge }),
        })

        if (useCode && sandbox) {
          const run = yield* sandbox<{ readonly deliver: readonly string[] }>({
            emit,
            signal,
            phase: "lookup",
            messages: calls.ask(pre, input, askDoc),
            model,
            seed,
            maxSteps: 4,
            host: {
              anchorNodeId,
              anchorPath: path,
              state: visibleState ?? {},
              initialState: compiledState.initial,
              projectState: compiledState.visibleState,
              derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
              notes,
              lookup,
            },
            decided: decisionFailed ? "off" : decider,
            commitKeys: ["deliver"],
            validateCommit: (val) => {
              if (!isRecord(val)) return { ok: false, message: "commit value must be an object" }
              const rawDeliver = val["deliver"] ?? []
              if (!Array.isArray(rawDeliver) || !rawDeliver.every((x) => typeof x === "string"))
                return { ok: false, message: "`deliver` must be an array of resourceId strings" }
              const deliver = [...new Set(rawDeliver)]
              if (deliver.length > 0) {
                const check = lookup.planDeliveries(deliver)
                if (!check.ok) return { ok: false, message: check.message }
              }
              return { ok: true, value: { deliver } }
            },
          })
          // Degrades in place: what phase 1 delivered stands, and the stage says why.
          if (run.status !== "committed") {
            stages.lookup = { status: "failed", error: run.error }
            return
          }
          if (run.value.deliver.length) {
            const res = lookup.read(run.value.deliver)
            if (!res.ok) return yield* modelError(new Error(res.message))
          }
          return
        }

        // Fast Path B: single 0-tool `calls.obj`
        const result = yield* calls.obj(emit, "lookup", LookupOutput, calls.ask(pre, input, askDoc), {
          resolved: model,
        })
        const validIds: string[] = []
        for (const id of result.deliver) {
          if (lookup.planDeliveries([...validIds, id]).ok) validIds.push(id)
        }
        if (validIds.length) lookup.read(validIds)
      })

      const beforeDelivered = lookup.delivered.length
      const beforeDisclosures = lookup.disclosures.length
      const done = yield* untilStop(signal, Effect.result(llmStep))
      if (Option.isNone(done)) return undefined
      if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)

      if (lookup.delivered.length > beforeDelivered) deliveries.push(...lookup.delivered.slice(beforeDelivered))
      if (lookup.disclosures.length > beforeDisclosures) looked.push(...lookup.disclosures.slice(beforeDisclosures))
      const gate = lookup.disclosures.length > beforeDisclosures ? runGate(looked) : preGate
      deliveries = applyOffers(deliveries, gate.offered)

      return {
        deliveries,
        disclosures: gate.disclosures,
        direction,
        stages,
      }
    })
}
