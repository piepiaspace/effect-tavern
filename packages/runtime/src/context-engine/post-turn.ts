// Post-turn & sleep off-stage work: the motifs of the recent scenes, and a dream's answer.
import { Effect, Schema } from "effect"
import { epoch } from "../projection.ts"
import type { Turn } from "../journal.ts"
import { ModelRouter, type ModelFailure } from "../capabilities/env.ts"
import type { State as Paths } from "../cond.ts"
import { DreamOutput, DreamPick, dreamReference, noteBodies, validateDreamCommit } from "./dream.ts"
import type { Notes } from "./notes.ts"
import { DREAM, DREAM_CODE, DREAM_PICK } from "./prompts.ts"
import { sandboxSessionFor } from "./sandbox-session.ts"
import { recentScenes, type ContextEngineDeps } from "./shared.ts"

const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })

export interface PrepareMotifsInput {
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Paths
}

export interface RunDreamInput {
  /** The branch up to the node the dream stands on. */
  readonly path: readonly Turn[]
  readonly pre: Paths
  /** The turns since the notes were last kept, within the request's ceiling. */
  readonly fresh: readonly Turn[]
  /** The notes in force at the node. */
  readonly notes: Notes
  /** The state at the node, and what the card derives from it: what the notes need not repeat. */
  readonly state: Schema.Json
  readonly derived: Readonly<Record<string, Schema.Json>>
}

/** A dream's documents: in the sandbox, the one it probes from; without, the one showing every body when they fit the
 *  evidence budget, the one asking which to open when they do not, and the one over the bodies it opened. */
const dreamDocuments =
  ({ compiledState, ask: askAt, evidence }: Pick<ContextEngineDeps, "compiledState" | "ask" | "evidence">) =>
  (args: RunDreamInput) => {
    const { path, pre, fresh, notes, state, derived } = args
    const stateText = compiledState.newsStateText(state)
    const ask = (reference: readonly string[], task: string) =>
      askAt(pre, path.at(-1)!.input, { stage: "direct", sleep: "dream", reference, task })
    const shown = (opened: ReturnType<typeof noteBodies>) =>
      ask(dreamReference(fresh, notes, { state: stateText, derived, bodies: opened.block }), DREAM)
    return {
      code: ask(dreamReference(fresh, notes, { state: stateText, codeMode: true }), DREAM_CODE),
      /** Every body, when they fit. */
      whole: () => {
        const all = noteBodies([...notes.keys()], notes, evidence.readNoteBodies)
        return all.shown.size < notes.size ? undefined : all
      },
      pick: ask(dreamReference(fresh, notes, { state: stateText, derived }), DREAM_PICK),
      shown,
    }
  }

/** The first document a dream sends (the prompt compiler's): it needs no engine. */
export const dreamStageDocument =
  (deps: Pick<ContextEngineDeps, "compiledState" | "ask" | "evidence">) => (args: RunDreamInput, codeMode: boolean) => {
    const d = dreamDocuments(deps)(args)
    if (codeMode) return d.code
    const whole = d.whole()
    return whole ? d.shown(whole) : d.pick
  }

export const makePostTurn = (deps: ContextEngineDeps) => {
  const { compiledState, ask: askAt, evidence } = deps
  const sandbox = sandboxSessionFor(deps)

  /** The recurring imagery of the recent scenes, trimmed and once each; none on a quiet branch. */
  const prepareMotifs = (args: PrepareMotifsInput): Effect.Effect<readonly string[], ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const { path, node, pre } = args
      const router = yield* ModelRouter
      const history = recentScenes(epoch(path))
      const out = yield* router.object(
        "direct",
        MotifsOutput,
        askAt(pre, node.input, { stage: "direct", sleep: "motifs", history }),
      )
      return [...new Set(out.motifs?.map((s) => s.trim()).filter(Boolean))]
    })

  /** A dream's answer, and the notes it read whole (all it may rewrite). With tools, the sandbox: it opens what it
   *  judges worth checking. Without, the notes it is shown: every body when they fit the evidence budget, else first the
   *  ones it picks from the directory. */
  const runDream = (
    args: RunDreamInput,
  ): Effect.Effect<{ readonly out: DreamOutput; readonly read: ReadonlySet<string> }, ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const { path, notes, state, derived } = args
      const router = yield* ModelRouter
      const node = path.at(-1)!
      const d = dreamDocuments(deps)(args)
      const model = yield* router.modelFor("direct", { task: "dream" })
      const read = new Set<string>()
      const fallback = () =>
        Effect.gen(function* () {
          let opened = d.whole()
          if (!opened) {
            const pick = yield* router.object("direct", DreamPick, d.pick, { task: "dream", resolved: model })
            opened = noteBodies(pick.inspect, notes, evidence.readNoteBodies)
          }
          for (const key of opened.shown) read.add(key)
          return d.shown(opened)
        })
      const out = yield* sandbox({
        phase: "direct",
        messages: d.code,
        model,
        seed: node.seed ?? node.id,
        host: {
          anchorNodeId: node.id,
          anchorPath: path,
          notes,
          state: compiledState.visibleState(state),
          compiled: compiledState,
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

  return { prepareMotifs, runDream }
}
