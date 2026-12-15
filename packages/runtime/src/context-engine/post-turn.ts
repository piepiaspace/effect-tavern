// Post-turn & sleep off-stage orchestration (`prepareMotifs`, `runDream` and `runRecordCodeMode`).
import type { Model } from "@effect-tavern/provider"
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
import { DreamOutput, DreamPick, dreamReference, noteBodies, validateDreamCommit } from "./dream.ts"
import type { Notes } from "./notes.ts"
import { DREAM, DREAM_CODE, DREAM_PICK } from "./prompts.ts"
import { sandboxSessionFor } from "./sandbox-session.ts"
import { isRecord, recentScenes, RECORD_STATE_SNAPSHOT_MAX_BYTES, type ContextEngineDeps } from "./shared.ts"

const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })

export interface PrepareMotifsInput {
  readonly emit: Emit
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
}

export interface RunDreamInput {
  readonly emit: Emit
  readonly signal: TurnSignal
  /** The branch up to the node the dream stands on. */
  readonly path: readonly Turn[]
  readonly pre: Parameters<ReturnType<typeof callsFor>["ask"]>[0]
  /** The turns since the notes were last kept, within the request's ceiling. */
  readonly fresh: readonly Turn[]
  /** The notes in force at the node. */
  readonly notes: Notes
  /** The state at the node, and what the card derives from it: what the notes need not repeat. */
  readonly state: Schema.Json
  readonly derived: Readonly<Record<string, Schema.Json>>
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
  readonly prose: string
  readonly bake: (nextState: Schema.Json | undefined, events: readonly string[]) => T
  readonly resolvedModel?: Model
}

export const makePostTurn = (deps: ContextEngineDeps) => {
  const { compiledState, calls, evidence } = deps
  const sandbox = sandboxSessionFor(deps)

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

  /** A dream's answer, and the notes it read whole (all it may rewrite). With tools, the sandbox:
   *  it opens what it judges worth checking. Without, the notes it is shown: every body when they fit the evidence
   *  budget, else first the ones it picks from the directory. */
  const runDream = (
    args: RunDreamInput,
  ): Effect.Effect<{ readonly out: DreamOutput; readonly read: ReadonlySet<string> }, TurnError> =>
    Effect.gen(function* () {
      const { emit, signal, path, pre, fresh, notes, state, derived } = args
      const node = path.at(-1)!
      const stateText = compiledState.newsStateText(state)
      const ask = (reference: readonly string[], task: string) =>
        calls.ask(pre, node.input, { stage: "direct", sleep: "dream", reference, task })
      const model = yield* calls.resolveModel("direct", emit, { task: "dream" })
      const read = new Set<string>()
      const fallback = () =>
        Effect.gen(function* () {
          let shown = noteBodies([...notes.keys()], notes, evidence.readNoteBodies)
          if (shown.shown.size < notes.size) {
            const pick = yield* calls.obj(
              emit,
              "direct",
              DreamPick,
              ask(dreamReference(fresh, notes, { state: stateText, derived }), DREAM_PICK),
              { task: "dream", cache: "off", resolved: model },
            )
            shown = noteBodies(pick.inspect, notes, evidence.readNoteBodies)
          }
          for (const key of shown.shown) read.add(key)
          return ask(dreamReference(fresh, notes, { state: stateText, derived, bodies: shown.block }), DREAM)
        })
      const out = yield* sandbox({
        emit,
        signal,
        phase: "direct",
        messages: ask(dreamReference(fresh, notes, { state: stateText, codeMode: true }), DREAM_CODE),
        model: model.cache === "1h" ? { ...model, cache: "5m" } : model,
        seed: node.seed ?? node.id,
        host: {
          anchorNodeId: node.id,
          anchorPath: path,
          notes,
          state: compiledState.visibleState(state),
          initialState: compiledState.initial,
          projectState: compiledState.visibleState,
          derived,
          readNotes: read,
        },
        decided: "off",
        schema: DreamOutput,
        validateCommit: (value) => validateDreamCommit(path, notes, read, value),
        fallback,
      })
      return { out, read }
    })

  const runRecordCodeMode = <T>(args: RunRecordCodeModeInput<T>): Effect.Effect<T, TurnError> =>
    Effect.gen(function* () {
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
        prose,
        bake,
        resolvedModel,
      } = args
      const stateJson = JSON.stringify(baseState)
      const inlineState = utf8Bytes(stateJson) <= RECORD_STATE_SNAPSHOT_MAX_BYTES ? stateJson : undefined

      return yield* sandbox<T>({
        emit,
        signal,
        phase: "record",
        messages: calls.ask(
          context,
          input,
          recordAsk({
            state: inlineState,
            schema: stateSignature,
            prose,
            codeMode: true,
          }),
        ),
        model: resolvedModel,
        seed,
        host: {
          anchorNodeId,
          anchorPath: path,
          notes,
          state: baseState,
          initialState: compiledState.initial,
          derived: (context.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
        },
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
    })

  return { prepareMotifs, runDream, runRecordCodeMode }
}
