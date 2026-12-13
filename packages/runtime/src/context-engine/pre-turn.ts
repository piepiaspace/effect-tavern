// Unified pre-turn decision funnel (`prepareTurn`):
// 1. 0-LLM pre-checks (BoundDecision lookup + gate offers + deviation probe) -> (needLookup, needDirect)
// 2. 0ms pass-through when (!needLookup && !needDirect)
// 3. At most ONE LLM call (Fast Path B `calls.obj` or Heavy Path C `run_code`) tailored to (needLookup, needDirect)
import { modelError } from "@effect-tavern/provider"
import { Effect, Option, Schema } from "effect"
import { catalogBlock, contextLookup, latest, type DeliverySnapshot, type Resource } from "../context.ts"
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
import { createOffstageHost, createRunCodeTool, isRunCodeCommit } from "./host.ts"
import {
  decideUsageValue,
  emptyDecideUsage,
  recentScenes,
  shouldUseDirectCodeMode,
  type ContextEngineDeps,
} from "./shared.ts"

const DEVIATION =
  "Does the player's new input sharply redirect the story away from the previous scene, stage directions or established outline? Answer yes only for a material change of course that needs fresh direction. An ordinary continuation, pause or stylistic request is no."

const LookupOnlyOutput = Schema.Struct({ deliver: Schema.Array(Schema.String) })
const LookupWithDirectorOutput = Schema.Struct({
  deliver: Schema.Array(Schema.String),
  nextDirection: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const DirectionOnlyOutput = Schema.Struct({ nextDirection: Schema.optionalKey(Schema.NullOr(Schema.String)) })

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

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

export type PreTurnDirectPlan = "skip" | "probe" | "run"

/** Pure mechanical gate for pre-turn `direct`: skips with 0ms pass-through when there is no playbook,
 *  inherited notebook, rules, fresh deliveries/offers, or pending lookup to steer. */
export const planPreTurnDirect = (input: {
  readonly hasDirector: boolean
  readonly playbook?: string
  readonly notebook?: StageNotebook
  readonly hasRules: boolean
  readonly first: boolean
  readonly freshContext: boolean
  readonly needLookup: boolean
}): PreTurnDirectPlan => {
  if (!input.hasDirector) return "skip"
  if (input.needLookup) return "run"
  const hasMaterial = Boolean(input.playbook || input.notebook || input.hasRules || input.freshContext)
  if (!hasMaterial) return "skip"
  return input.first || input.freshContext ? "run" : "probe"
}

export const makePrepareTurn = (deps: ContextEngineDeps) => {
  const { card, compiledState, named, rules, calls, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const directorSpec = card.director
  const playbook =
    typeof directorSpec === "object" && directorSpec.playbook !== undefined
      ? named(directorSpec.playbook).trim() || undefined
      : undefined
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
      const queryText = input.text || input.note || ""

      // ── Phase 1: 0-LLM pre-checks (BoundDecision lookup + gate offers + deviation probe) ──
      let decider: Decided | undefined
      let needLookup = false
      let judgedSettled = false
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
              judgedSettled = true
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

      // Pure gate preview so `needDirect` sees any offers already open before the LLM step;
      // actual `applyOffers` runs after lookup so layer-1 deliveries always precede layer-2 offers.
      const preGate = runGate(looked)

      let needDirect = false
      const freshContext = selectedCount > 0 || lookup.delivered.length > 0 || preGate.offered.length > 0
      const directPlan = planPreTurnDirect({
        hasDirector,
        playbook,
        notebook,
        hasRules: rules().length > 0,
        first,
        freshContext,
        needLookup,
      })
      if (directPlan === "run") {
        needDirect = true
      } else if (directPlan === "probe" && parent) {
        const probe = yield* untilStop(signal, Effect.result(checkDeviation(emit, parent, notebook, input)))
        if (Option.isNone(probe)) return undefined
        if (probe.value._tag === "Failure") stages.direct = failed(probe.value.failure)
        else needDirect = Boolean(probe.value.success)
      }

      // ── Phase 2: 0ms zero-call pass-through ──
      if (!needLookup && !needDirect) {
        deliveries = applyOffers(deliveries, preGate.offered)
        return { deliveries, disclosures: preGate.disclosures, direction: turnDirection(ready, input.note), stages }
      }

      // ── Phase 3: At most ONE LLM call tailored to (needLookup, needDirect) ──
      const phase: "lookup" | "direct" = needLookup ? "lookup" : "direct"
      const history = boundary ? [] : recentScenes(epoch(path))
      let finalDirection = ready

      const llmStep = Effect.gen(function* () {
        const view = needLookup ? lookup.catalog(queryText) : undefined
        const model = yield* calls.resolveModel(phase, emit)
        const useCode = shouldUseDirectCodeMode({
          card,
          needDirect,
          catalog: view,
          model,
          hasSandbox,
        })

        if (useCode && runCodeModeEffect) {
          const d = phase === "lookup" && decider ? decider : yield* Effect.result(calls.resolveDecision(phase, emit))
          const decision = decisionFailed ? undefined : d._tag === "Success" ? d.success : undefined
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

          let committed: { deliver: readonly string[]; hasDirection: boolean; nextDirection?: string } | undefined
          const tool = createRunCodeTool({
            runCodeModeEffect,
            host,
            signal,
            seed,
            maxSteps: 4,
            decideUsage,
            validateCommit: (val) => {
              if (!isRecord(val)) return { ok: false, message: "commit value must be an object" }
              let deliver: string[] = []
              if (needLookup && val["deliver"] !== undefined) {
                const rawDeliver = val["deliver"]
                if (!Array.isArray(rawDeliver) || !rawDeliver.every((x) => typeof x === "string"))
                  return { ok: false, message: "`deliver` must be an array of resourceId strings" }
                deliver = [...new Set(rawDeliver)]
                if (deliver.length > 0) {
                  const check = lookup.planDeliveries(deliver)
                  if (!check.ok) return { ok: false, message: check.message }
                }
              }
              const rawDir = val["nextDirection"]
              if (needDirect && rawDir !== undefined && rawDir !== null && typeof rawDir !== "string")
                return { ok: false, message: "`nextDirection` must be a string or null when provided" }
              const hasDir = needDirect && Object.hasOwn(val, "nextDirection")
              committed = {
                deliver,
                hasDirection: hasDir,
                ...(hasDir && typeof rawDir === "string" && rawDir.trim() ? { nextDirection: rawDir.trim() } : {}),
              }
              return { ok: true, value: committed }
            },
          })

          const askDoc = needLookup
            ? lookupAsk({
                context: latest([...resident, ...deliveries]).map(lookup.told),
                state: visibleStateText,
                derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
                notebook: needDirect ? notebook : undefined,
                playbook: needDirect ? playbook : undefined,
                rules: needDirect ? rules() : undefined,
                history: needDirect ? history : history.slice(-1),
                hasDirector: needDirect,
                codeMode: true,
                catalog: catalogBlock(view!, { includeJudge: !judgedSettled }),
              })
            : directAsk({
                codeMode: true,
                playbook,
                rules: rules(),
                history,
                state: visibleState ?? {},
                derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
                notebook,
                recalled: deliveries.map((x) => x.text),
              })

          const outcome = yield* calls.native(
            emit,
            phase,
            calls.ask(pre, input, askDoc),
            {
              tools: { run_code: tool },
              completion: { tool: "run_code", when: isRunCodeCommit },
              budget: { maxSteps: 4, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
              call: { name: phase },
            },
            { extraUsage: () => decideUsageValue(decideUsage), resolved: model },
          )
          if (outcome.status !== "completed" || !committed) {
            stages[phase] = { status: "failed", error: `stage did not commit (${outcome.status})` }
            if (needLookup && needDirect) stages.direct = stages[phase]
            return
          }
          if (committed.deliver.length) {
            const res = lookup.read(committed.deliver)
            if (!res.ok) return yield* modelError(new Error(res.message))
          }
          if (needDirect) {
            finalDirection = committed.hasDirection ? committed.nextDirection : undefined
          }
          return
        }

        // Fast Path B: single 0-tool `calls.obj`
        if (needLookup) {
          const outSchema = needDirect ? LookupWithDirectorOutput : LookupOnlyOutput
          const result = (yield* calls.obj(
            emit,
            "lookup",
            outSchema,
            calls.ask(
              pre,
              input,
              lookupAsk({
                context: latest([...resident, ...deliveries]).map(lookup.told),
                state: visibleStateText,
                derived: needDirect ? (pre.derived as Readonly<Record<string, unknown>> | undefined) : undefined,
                notebook: needDirect ? notebook : undefined,
                playbook: needDirect ? playbook : undefined,
                rules: needDirect ? rules() : undefined,
                history: needDirect ? history : history.slice(-1),
                hasDirector: needDirect,
                catalog: catalogBlock(view!, { includeJudge: !judgedSettled }),
              }),
            ),
            { resolved: model },
          )) as { deliver?: readonly string[]; nextDirection?: string | null }
          const validIds: string[] = []
          for (const id of result.deliver ?? []) {
            if (lookup.planDeliveries([...validIds, id]).ok) validIds.push(id)
          }
          if (validIds.length) lookup.read(validIds)
          if (needDirect)
            finalDirection =
              typeof result.nextDirection === "string" ? result.nextDirection.trim() || undefined : undefined
          return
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
              history,
              state: visibleState ?? {},
              derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
              notebook,
              recalled: deliveries.map((d) => d.text),
            }),
          ),
          { resolved: model },
        )
        finalDirection = typeof result.nextDirection === "string" ? result.nextDirection.trim() || undefined : undefined
      })

      const beforeDelivered = lookup.delivered.length
      const beforeDisclosures = lookup.disclosures.length
      const done = yield* untilStop(signal, Effect.result(llmStep))
      if (Option.isNone(done)) return undefined
      if (done.value._tag === "Failure") {
        stages[phase] = failed(done.value.failure)
        if (needLookup && needDirect) stages.direct = stages[phase]
      }

      if (lookup.delivered.length > beforeDelivered) deliveries.push(...lookup.delivered.slice(beforeDelivered))
      if (lookup.disclosures.length > beforeDisclosures) looked.push(...lookup.disclosures.slice(beforeDisclosures))
      const gate = lookup.disclosures.length > beforeDisclosures ? runGate(looked) : preGate
      deliveries = applyOffers(deliveries, gate.offered)

      return {
        deliveries,
        disclosures: gate.disclosures,
        direction: turnDirection(finalDirection, input.note),
        stages,
      }
    })
}
