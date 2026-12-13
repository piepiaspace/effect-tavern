// Post-turn & sleep off-stage orchestration (`prepareSleep` and `runRecordCodeMode`).
import { modelError, type Model } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import { contextLookup, latest, type DeliverySnapshot, type Resource } from "../context.ts"
import { epoch } from "../history.ts"
import type { NodeId } from "../ids.ts"
import { StageNotebook, type Input, type Turn } from "../journal.ts"
import type { callsFor } from "../pipeline/calls.ts"
import type { Emit } from "../pipeline/events.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import { directAsk, recordAsk } from "../request.ts"
import type { TurnError } from "../session.ts"
import { utf8Bytes } from "./evidence.ts"
import { noteDirectory } from "./notes-host.ts"
import type { Notes } from "./notes.ts"
import { sandboxSessionFor } from "./sandbox-session.ts"
import {
  isRecord,
  recentScenes,
  RECORD_STATE_SNAPSHOT_MAX_BYTES,
  shouldUseDirectCodeMode,
  type ContextEngineDeps,
} from "./shared.ts"

const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })
const EditorialNotesOutput = Schema.Struct({ ...StageNotebook.fields, ...MotifsOutput.fields })
const decodeEditorialNotes = Schema.decodeUnknownSync(EditorialNotesOutput)
const decodeStageNotebook = Schema.decodeUnknownSync(StageNotebook)

export interface PrepareSleepInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  /** The notes in force on `path`. */
  readonly notes: Notes
  readonly inherited?: StageNotebook
  readonly direct: boolean
  readonly review: boolean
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
  const { card, compiledState, named, rules, calls, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const sandbox = runCodeModeEffect && sandboxSessionFor({ calls, evidence, runCodeModeEffect })
  const directorSpec = card.director
  const playbook =
    typeof directorSpec === "object" && directorSpec.playbook !== undefined ? named(directorSpec.playbook) : undefined

  const prepareSleep = (args: PrepareSleepInput): Effect.Effect<typeof EditorialNotesOutput.Type, TurnError> =>
    Effect.gen(function* () {
      const { emit, signal, path, node, pre, resources, resident, notes, inherited, direct, review } = args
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
      const newsVisibleState = compiledState.isEmpty ? ({} as Schema.Json) : compiledState.newsState(visibleState)
      const lookup = contextLookup(resources, latest([...resident, ...node.deliveries]))
      const catalogView = lookup.catalog("")
      const model = yield* calls.resolveModel("direct", emit)
      const useCode = shouldUseDirectCodeMode({
        card,
        catalog: catalogView,
        model,
        hasSandbox,
      })

      if (useCode && sandbox) {
        const decodeNotes = review ? decodeEditorialNotes : decodeStageNotebook
        const run = yield* sandbox<typeof EditorialNotesOutput.Type>({
          emit,
          signal,
          phase: "direct",
          messages: calls.ask(
            pre,
            node.input,
            directAsk({
              sleep: review ? "review" : "notebook",
              codeMode: true,
              playbook,
              rules: rules(),
              history,
              state: newsVisibleState,
              derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
              notebook: inherited,
              recalled: node.deliveries.map((d) => d.text),
              notes: noteDirectory(notes),
            }),
          ),
          model,
          seed: node.seed ?? 0,
          maxSteps: 4,
          host: {
            anchorNodeId: node.id,
            anchorPath: path,
            state: visibleState,
            initialState: compiledState.initial,
            projectState: compiledState.visibleState,
            derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
            notebook: inherited,
            notes,
            lookup,
          },
          commitKeys: Object.keys((review ? EditorialNotesOutput : StageNotebook).fields),
          validateCommit: (val) => {
            try {
              return { ok: true, value: decodeNotes(val ?? {}) }
            } catch (cause) {
              return { ok: false, message: cause instanceof Error ? cause.message : String(cause) }
            }
          },
        })
        // No commit leaves the branch's notes as they are: the node inherits its ancestors' notebook.
        return run.status === "committed" ? run.value : {}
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
            state: newsVisibleState,
            derived: pre.derived as Readonly<Record<string, unknown>> | undefined,
            notebook: inherited,
            recalled: node.deliveries.map((d) => d.text),
            notes: noteDirectory(notes),
          }),
        ),
        { resolved: model },
      )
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

  return { prepareSleep, runRecordCodeMode }
}
