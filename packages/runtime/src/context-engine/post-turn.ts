// Post-turn & sleep off-stage orchestration (`prepareMotifs`, `runDream` and `runRecordCodeMode`).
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
import { DreamOutput, DreamPick, dreamReference, noteBodies, planDream } from "./dream.ts"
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

  /** A dream's answer, and the notes it read whole (all it may rewrite). With tools and notes to read, the sandbox:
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
      if (sandbox && model.tools !== false && notes.size) {
        const read = new Set<string>()
        // the loop reads its prefix back within seconds: a short-lived cache pays, an hour's write does not
        const loop = model.cache === "1h" ? { ...model, cache: "5m" as const } : model
        const run = yield* sandbox<DreamOutput>({
          emit,
          signal,
          phase: "direct",
          task: "dream",
          messages: ask(dreamReference(fresh, notes, { state: stateText, codeMode: true }), DREAM_CODE),
          model: loop,
          seed: node.seed ?? node.id,
          maxSteps: 4,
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
          commitKeys: ["notes", "forget"],
          validateCommit: (value) => {
            const decoded = Schema.decodeUnknownExit(DreamOutput)(value)
            if (decoded._tag === "Failure")
              return {
                ok: false,
                message: "commit value must be `{ notes?: [{ key, summary, body, turnRefs }], forget?: string[] }`",
              }
            const { refused } = planDream(path, { before: notes, now: notes, read }, decoded.value)
            return refused.length ? { ok: false, message: refused.join("\n") } : { ok: true, value: decoded.value }
          },
        })
        if (run.status !== "committed") return yield* modelError(new Error(`dream ${run.error}`))
        return { out: run.value, read }
      }
      const answer = (shown: { readonly block?: string; readonly shown: ReadonlySet<string> }) =>
        calls
          .obj(
            emit,
            "direct",
            DreamOutput,
            ask(dreamReference(fresh, notes, { state: stateText, bodies: shown.block }), DREAM),
            {
              task: "dream",
              cache: "off",
              resolved: model,
            },
          )
          .pipe(Effect.map((out) => ({ out, read: shown.shown })))
      const all = noteBodies([...notes.keys()], notes, evidence.readNoteBodies)
      if (all.shown.size === notes.size) return yield* answer(all)
      const pick = yield* calls.obj(
        emit,
        "direct",
        DreamPick,
        ask(dreamReference(fresh, notes, { state: stateText }), DREAM_PICK),
        {
          task: "dream",
          cache: "off",
          resolved: model,
        },
      )
      return yield* answer(noteBodies(pick.inspect, notes, evidence.readNoteBodies))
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

  return { prepareMotifs, runDream, runRecordCodeMode }
}
