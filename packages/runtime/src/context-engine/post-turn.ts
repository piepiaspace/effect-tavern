import { makeEvidenceLedger, type CapabilityPack } from "../agents/index.ts"
import { openWork } from "../story-agents.ts"
// Post-turn & sleep off-stage work: the motifs of the recent scenes, and a dream's answer.
import { Effect, Schema } from "effect"
import { memoryEpoch, transcriptEpoch } from "../epoch.ts"
import type { Turn } from "../journal.ts"
import { ModelRouter, type ModelFailure } from "../capabilities/env.ts"
import type { State as Paths } from "../cond.ts"
import { DreamOutput, DreamPick, dreamReference, noteBodies, validateDreamCommit } from "./dream.ts"
import type { Notes } from "./notes.ts"
import { DREAM, DREAM_AGENT, DREAM_PICK, hostApi } from "./prompts.ts"
import type { ExecutionMode } from "../plan.ts"
import type { Rejected } from "../rejected.ts"
import { dataStageFor } from "./data-stage.ts"
import { recentScenes, type ContextEngineDeps } from "./shared.ts"

/** A dream is no one's wait: it reads and writes more than a foreground stage. */
const DREAM_BUDGET = { maxTotalOutputTokens: 24_576 }
const MotifsOutput = Schema.Struct({ motifs: Schema.optionalKey(Schema.Array(Schema.String)) })

export interface PrepareMotifsInput {
  readonly path: readonly Turn[]
  readonly node: Turn
  readonly pre: Paths
}

export interface RunDreamInput {
  /** Fixed by a caller that has a form in mind. Unset, the notes decide: one request when every body fits. */
  readonly execution?: ExecutionMode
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

/** Every note's body, when they fit the evidence budget together. */
const wholeNotes = (notes: Notes, evidence: ContextEngineDeps["evidence"]) => {
  const all = noteBodies([...notes.keys()], notes, evidence.readNoteBodies)
  return all.shown.size < notes.size ? undefined : all
}

/** A dream's documents: the one showing every body when they fit the evidence budget; when they do not, the one a loop
 *  reads on from, or the one asking which to open and the one over the bodies it opened. */
const dreamDocuments =
  ({
    compiledState,
    ask: askAt,
    evidence,
    sources,
  }: Pick<ContextEngineDeps, "compiledState" | "ask" | "evidence" | "sources">) =>
  (args: RunDreamInput) => {
    const { path, pre, fresh, notes, state, derived } = args
    const stateText = compiledState.newsStateText(state)
    const ask = (reference: readonly string[], task: string, agent = false) =>
      askAt(pre, path.at(-1)!.input, {
        stage: "direct",
        sleep: "dream",
        reference,
        task,
        ...(agent && { agent: true }),
      })
    const shown = (opened: ReturnType<typeof noteBodies>) =>
      ask(dreamReference(fresh, notes, { state: stateText, derived, bodies: opened.block }), DREAM)
    return {
      agent: (codeMode: boolean, capabilities?: ReadonlySet<CapabilityPack>) =>
        ask(
          dreamReference(fresh, notes, {
            state: stateText,
            derived,
            hostApi: codeMode ? hostApi("dream", sources, capabilities) : undefined,
          }),
          DREAM_AGENT,
          true,
        ),
      /** Every body, when they fit. */
      whole: () => wholeNotes(notes, evidence),
      pick: ask(dreamReference(fresh, notes, { state: stateText, derived }), DREAM_PICK),
      shown,
    }
  }

/** The form the notes leave a dream: one request when every body fits what it may be shown, else its role's. */
export const dreamForm = (
  { evidence }: Pick<ContextEngineDeps, "evidence">,
  { execution, notes }: Pick<RunDreamInput, "execution" | "notes">,
): ExecutionMode | undefined => execution ?? (wholeNotes(notes, evidence) ? "direct" : undefined)

/** The works a dream asks its models for, first request first. One request cannot show notes that do not all fit, so
 *  it is asked which to open before it is asked to dream; a loop opens them itself. */
export const dreamWorks = (loops: boolean, fits: () => boolean): readonly ["dream"] | readonly ["dreamPick", "dream"] =>
  loops || fits() ? ["dream"] : ["dreamPick", "dream"]

/** The first document a dream sends (the prompt compiler's), which is that of the first of its works: it needs no
 *  engine. */
export const dreamStageDocument =
  (deps: Pick<ContextEngineDeps, "compiledState" | "ask" | "evidence" | "sources">) =>
  (args: RunDreamInput, codeMode: boolean) => {
    const d = dreamDocuments(deps)(args)
    if (args.execution === "agent") return d.agent(codeMode)
    const whole = d.whole()
    return whole ? d.shown(whole) : d.pick
  }

export const makePostTurn = (deps: ContextEngineDeps) => {
  const { compiledState, ask: askAt, evidence } = deps
  const runStage = dataStageFor(deps)

  /** The recurring imagery of the recent scenes, trimmed and once each; none on a quiet branch. */
  const prepareMotifs = (
    args: PrepareMotifsInput,
  ): Effect.Effect<readonly string[], ModelFailure | Rejected, ModelRouter> =>
    Effect.gen(function* () {
      const { path, node, pre } = args
      const router = yield* ModelRouter
      const history = recentScenes(transcriptEpoch(path))
      const { invocation, about } = yield* openWork(router, "motifs", { slot: "direct" })
      const document = askAt(pre, node.input, { stage: "direct", sleep: "motifs", history })
      const out = yield* invocation.run(router.object("direct", MotifsOutput, (m) => document(m, invocation), about))
      return [...new Set(out.motifs?.map((s) => s.trim()).filter(Boolean))]
    })

  /** A dream's answer, and the notes it read whole (all it may rewrite). When every body fits the evidence budget it is
   *  shown them and answers once. Otherwise a model with tools opens what it judges worth checking, and one without
   *  first picks from the directory what it is then shown. */
  const runDream = (
    args: RunDreamInput,
  ): Effect.Effect<
    { readonly out: DreamOutput; readonly read: ReadonlySet<string> },
    ModelFailure | Rejected,
    ModelRouter
  > =>
    Effect.gen(function* () {
      const { path, notes, state, derived } = args
      const router = yield* ModelRouter
      const node = path.at(-1)!
      const d = dreamDocuments(deps)(args)
      const ledger = makeEvidenceLedger()
      const direct = () =>
        Effect.gen(function* () {
          let opened = d.whole()
          if (!opened) {
            const task = { task: "dream" as const }
            const { invocation, about } = yield* openWork(router, "dreamPick", { slot: "direct", about: task })
            const pick = yield* invocation.run(
              router.object("direct", DreamPick, (m) => d.pick(m, invocation), { ...about, ...task }),
            )
            opened = noteBodies(pick.inspect, notes, evidence.readNoteBodies)
          }
          for (const key of opened.shown) ledger.acceptNote(key)
          return d.shown(opened)
        })
      const out = yield* runStage({
        execution: dreamForm(deps, args),
        phase: "direct",
        messages: (caps) => d.agent(caps.has("sandbox"), caps),
        defaults: DREAM_BUDGET,
        seed: node.seed ?? node.id,
        host: {
          anchorNodeId: node.id,
          anchorPath: path,
          transcript: memoryEpoch(path),
          withoutPlayerNotes: true,
          notes: deps.sources?.notes === false ? undefined : notes,
          state: deps.sources?.state === false ? undefined : state,
          compiled: compiledState,
          ...(deps.settleTurn && { settleTurn: deps.settleTurn }),
          derived,
        },
        ledger,
        decided: "off",
        schema: DreamOutput,
        validateCommit: (value, evidence) =>
          validateDreamCommit(path, notes, evidence.fullyReadNotes, value, args.fresh),
        direct,
      })
      return { out, read: ledger.snapshot().fullyReadNotes }
    })

  /** Whether every note's body can be shown at once. */
  const notesFit = (notes: Notes) => wholeNotes(notes, evidence) !== undefined

  return { prepareMotifs, runDream, notesFit }
}
