// Post-turn & sleep off-stage orchestration (`prepareSleep` and `runRecordCodeMode`).
import { modelError, type Model, type Usage } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { contextLookup, latest, type DeliverySnapshot, type Resource } from "../context.ts"
import { epoch } from "../history.ts"
import type { NodeId } from "../ids.ts"
import { StageNotebook, prose as proseOf, type Input, type Turn } from "../journal.ts"
import type { callsFor } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import { directAsk, recordAsk } from "../request.ts"
import type { TurnError } from "../session.ts"
import { utf8Bytes } from "./evidence.ts"
import {
  createOffstageHost,
  createRunCodeTool,
  emptyDecideUsage,
  isRunCodeCommit,
  type DecideUsageAccumulator,
} from "./host.ts"
import { shouldUseDirectCodeMode, type ContextEngineDeps } from "./shared.ts"

const RECORD_STATE_SNAPSHOT_MAX_BYTES = 16 * 1024

const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })
const EditorialNotesOutput = Schema.Struct({ ...StageNotebook.fields, ...MotifsOutput.fields })
const decodeEditorialNotes = Schema.decodeUnknownSync(EditorialNotesOutput)
const decodeStageNotebook = Schema.decodeUnknownSync(StageNotebook)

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

export interface PrepareSleepInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  readonly inherited?: StageNotebook
  readonly direct: boolean
  readonly review: boolean
}

export interface RunRecordCodeModeInput<T> {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  readonly context: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly baseState: Schema.Json
  readonly stateSignature: string
  readonly input: Input
  readonly direction?: string
  readonly prose: string
  readonly bake: (draftState: Schema.Json | undefined, events: readonly string[]) => T
  readonly resolvedModel?: Model
}

export const makePostTurn = (deps: ContextEngineDeps) => {
  const { card, compiledState, named, rules, calls, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const directorSpec = card.director
  const playbook = typeof directorSpec === "object" ? named(directorSpec.playbook) : undefined

  const prepareSleep = (args: PrepareSleepInput): Effect.Effect<typeof EditorialNotesOutput.Type, TurnError> =>
    Effect.gen(function* () {
      const { emit, signal, path, node, pre, resources, resident, inherited, direct, review } = args
      const history = recentScenes(epoch(path))
      if (!direct) {
        return yield* calls.obj(
          emit,
          "direct",
          MotifsOutput,
          calls.ask(pre, node.input, { stage: "direct", sleep: "motifs", history }),
        )
      }

      const visibleState = compiledState.isEmpty
        ? ({} as Schema.Json)
        : compiledState.visibleState(pre.state as Schema.Json)
      const lookup = contextLookup(resources, latest([...resident, ...node.deliveries]))
      const catalogView = lookup.catalog("")
      const model = yield* calls.resolveModel("direct", emit)
      const useCode = shouldUseDirectCodeMode({
        card,
        catalog: catalogView,
        hasReadableSections: lookup.hasReadableSections(),
        model,
        hasSandbox,
      })

      if (useCode && runCodeModeEffect) {
        const decider = yield* Effect.result(calls.resolveDecision("direct", emit))
        const decision = decider._tag === "Success" ? decider.success : undefined
        const decideUsage = emptyDecideUsage()
        const host = createOffstageHost({
          anchorNodeId: node.id,
          anchorPath: path,
          evidence,
          state: visibleState,
          derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
          notebook: inherited,
          lookup,
          decision,
          decideUsage,
        })
        const decodeNotes = review ? decodeEditorialNotes : decodeStageNotebook
        let committed: typeof EditorialNotesOutput.Type = {}
        const tool = createRunCodeTool({
          runCodeModeEffect,
          host,
          signal,
          seed: node.seed ?? 0,
          maxSteps: 4,
          decideUsage,
          validateCommit: (val) => {
            try {
              committed = decodeNotes(val ?? {})
              return { ok: true, value: committed }
            } catch (cause) {
              return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
            }
          },
        })
        const outcome = yield* calls.native(
          emit,
          "direct",
          calls.ask(
            pre,
            node.input,
            directAsk({
              sleep: review ? "review" : "notebook",
              codeMode: true,
              playbook,
              rules: rules(),
              history,
              state: visibleState,
              derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
              notebook: inherited,
              recalled: node.deliveries.map((d) => d.text),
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
        return outcome.status === "completed" ? committed : {}
      }

      return yield* calls.obj(
        emit,
        "direct",
        review ? EditorialNotesOutput : StageNotebook,
        calls.ask(
          pre,
          node.input,
          directAsk({
            sleep: review ? "review" : "notebook",
            playbook,
            rules: rules(),
            history,
            state: visibleState,
            derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
            notebook: inherited,
            recalled: node.deliveries.map((d) => d.text),
          }),
        ),
        { resolved: model },
      )
    })

  const runRecordCodeMode = <T>(args: RunRecordCodeModeInput<T>): Effect.Effect<T, TurnError> =>
    Effect.gen(function* () {
      if (!runCodeModeEffect) return yield* modelError(new Error("sandbox is unavailable for record code mode"))
      const {
        emit,
        signal,
        path,
        anchorNodeId,
        seed,
        context,
        baseState,
        stateSignature,
        input,
        direction,
        prose,
        bake,
        resolvedModel,
      } = args
      const decider = yield* Effect.result(calls.resolveDecision("record", emit))
      const decision = decider._tag === "Success" ? decider.success : undefined
      const decideUsage = emptyDecideUsage()
      const host = createOffstageHost({
        anchorNodeId,
        anchorPath: path,
        evidence,
        state: baseState,
        derived: (context.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
        decision,
        decideUsage,
      })

      let baked: T | undefined
      const tool = createRunCodeTool({
        runCodeModeEffect,
        host,
        signal,
        seed,
        maxSteps: 3,
        decideUsage,
        validateCommit: (val) => {
          if (!isRecord(val)) return { ok: false, message: "commit value must be an object `{ state?, events? }`" }
          const rawEvents = val["events"]
          if (rawEvents !== undefined && (!Array.isArray(rawEvents) || !rawEvents.every((x) => typeof x === "string")))
            return { ok: false, message: "`events` must be an array of strings" }
          try {
            baked = bake(val["state"] as Schema.Json | undefined, (rawEvents as readonly string[] | undefined) ?? [])
            return { ok: true, value: val }
          } catch (cause) {
            return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
          }
        },
      })

      const stateJson = JSON.stringify(baseState)
      const inlineState = utf8Bytes(stateJson) <= RECORD_STATE_SNAPSHOT_MAX_BYTES ? stateJson : undefined

      const outcome = yield* calls.native(
        emit,
        "record",
        calls.ask(
          context,
          input,
          recordAsk({
            state: inlineState,
            schema: stateSignature,
            direction,
            prose,
            codeMode: true,
          }),
        ),
        {
          tools: { run_code: tool },
          completion: { tool: "run_code", when: isRunCodeCommit },
          budget: { maxSteps: 3, maxTotalOutputTokens: 8192, timeoutMs: 60000 },
          call: { name: "record" },
        },
        { extraUsage: () => decideUsageValue(decideUsage), ...(resolvedModel && { resolved: resolvedModel }) },
      )
      if (outcome.status !== "completed" || baked === undefined) {
        return yield* modelError(new Error(`record code mode did not commit (${outcome.status})`))
      }
      return baked
    })

  return { prepareSleep, runRecordCodeMode }
}
