// Post-turn & sleep off-stage orchestration (`prepareMotifs` and `runRecordCodeMode`).
import { modelError, type Model } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { epoch } from "../history.ts"
import type { NodeId } from "../ids.ts"
import type { Input, Turn } from "../journal.ts"
import type { callsFor } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import { recordAsk } from "../request.ts"
import type { TurnError } from "../session.ts"
import { utf8Bytes } from "./evidence.ts"
import type { Notes } from "./notes.ts"
import { sandboxSessionFor } from "./sandbox-session.ts"
import { isRecord, recentScenes, RECORD_STATE_SNAPSHOT_MAX_BYTES, type ContextEngineDeps } from "./shared.ts"

const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })

export interface PrepareMotifsInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
}

export interface RunRecordCodeModeInput<T> {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly notes: Notes
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  readonly context: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly baseState: Schema.Json
  readonly stateSignature: string
  readonly input: Input
  readonly direction?: string
  readonly prose: string
  readonly bake: (nextState: Schema.Json | undefined, events: readonly string[]) => T
  readonly resolvedModel?: Model
}

export const makePostTurn = (deps: ContextEngineDeps) => {
  const { compiledState, calls, evidence, runCodeModeEffect } = deps
  const sandbox = runCodeModeEffect && sandboxSessionFor({ calls, evidence, runCodeModeEffect })

  /** The recurring imagery of the recent scenes, trimmed and once each; none on a quiet branch. */
  const prepareMotifs = (args: PrepareMotifsInput): Effect.Effect<readonly string[], TurnError> =>
    Effect.gen(function* () {
      const { emit, path, node, pre } = args
      const history = recentScenes(epoch(path))
      const out = yield* calls.obj(
        emit,
        "direct",
        MotifsOutput,
        calls.ask(pre, node.input, { stage: "direct", sleep: "motifs", history }),
      )
      return [...new Set(out.motifs?.map((s) => s.trim()).filter(Boolean))]
    })

  const runRecordCodeMode = <T>(args: RunRecordCodeModeInput<T>): Effect.Effect<T, TurnError> =>
    Effect.gen(function* () {
      if (!sandbox) return yield* modelError(new Error("sandbox is unavailable for record code mode"))
      const {
        emit,
        signal,
        path,
        notes,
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
      const stateJson = JSON.stringify(baseState)
      const inlineState = utf8Bytes(stateJson) <= RECORD_STATE_SNAPSHOT_MAX_BYTES ? stateJson : undefined

      const run = yield* sandbox<T>({
        emit,
        signal,
        phase: "record",
        messages: calls.ask(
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
        model: resolvedModel,
        seed,
        maxSteps: 3,
        host: {
          anchorNodeId,
          anchorPath: path,
          notes,
          state: baseState,
          initialState: compiledState.initial,
          derived: (context.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
        },
        // no `commitKeys`: looking at the state has the shape of writing it, and the world changes only by an explicit commit
        validateCommit: (val) => {
          if (!isRecord(val)) return { ok: false, message: "commit value must be an object `{ state?, events? }`" }
          const rawEvents = val["events"]
          if (rawEvents !== undefined && (!Array.isArray(rawEvents) || !rawEvents.every((x) => typeof x === "string")))
            return { ok: false, message: "`events` must be an array of strings" }
          try {
            return {
              ok: true,
              value: bake(val["state"] as Schema.Json | undefined, (rawEvents as readonly string[] | undefined) ?? []),
            }
          } catch (cause) {
            return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
          }
        },
      })

      if (run.status !== "committed") return yield* modelError(new Error(`record ${run.error}`))
      return run.value
    })

  return { prepareMotifs, runRecordCodeMode }
}
