import { openHandle, type CapabilityPack } from "../agents/index.ts"
// One pre-turn lookup. Skip empty scopes, try decision triage where applicable, then allow read-only probes.
// Only a validated selection can deliver resources and note bodies.
// Nothing here writes a direction: the player's line and note lead the turn, and off-stage material is reference.
import { filled } from "../prompt-input.ts"
import { Effect, Option, Schema } from "effect"
import {
  catalogBlock,
  contextLookup,
  freeze,
  latest,
  turnDeliveries,
  type DeliverySnapshot,
  type Resource,
} from "../context.ts"
import { TOP } from "../decision.ts"
import {
  buildLookupQuestions,
  evaluateLookupPlan,
  EMPTY_SELECTION,
  type LookupQuestionBatch,
  type ValidatedSelection,
} from "../lookup-triage.ts"
import type { NodeId, ResourceId } from "../ids.ts"
import type { Input, Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import { ExternalStageToolsRef, ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { ExternalEvidence } from "../external-evidence.ts"
import type { Boundary } from "../card.ts"
import type { State as Paths } from "../cond.ts"
import { memoryEpoch } from "../epoch.ts"
import type { ChronicleEntry } from "./chronicle.ts"
import { checkLeads, type LookupLeads } from "./leads.ts"
import { lookupCommit, type LookupPick } from "./lookup-commit.ts"
import { hostApi } from "./prompts.ts"
import { readsHistory, retiredTurns, windowOf } from "./recalled-history.ts"
import type { Decided } from "../pipeline/calls.ts"
import { failed } from "../stage-state.ts"
import { untilStop } from "../pipeline/signal.ts"
import { lookupAsk, sceneText, type SceneEntry } from "../request.ts"
import type { StageKey, StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import type { CompiledState } from "../state.ts"
import { makeRecalled, noteDirectory } from "./notes-host.ts"
import { cleanKey, dormantNotes, type NoteRecallSnapshot, type Notes } from "./notes.ts"
import type { ExecutionMode } from "../plan.ts"
import type { Rejected } from "../rejected.ts"
import { agentOfWork, decisionAgent, defaultAgents, storyGrants } from "../story-agents.ts"
import { dataStageFor } from "./data-stage.ts"
import { lastScene, type ContextEngineDeps } from "./shared.ts"

/** What a turn reads before its lookup: what the player invoked (each a resource they may read), delivered frozen at
 *  what is resident; a rerun (`base`) keeps its own deliveries and adds what it newly invokes. */
export const openTurn = (
  resources: readonly Resource[],
  resident: readonly DeliverySnapshot[],
  input: Input,
  base?: Pick<Turn, "deliveries" | "read" | "input">,
): { readonly deliveries: DeliverySnapshot[]; readonly looked: Disclosure[] } | { readonly invalid: ResourceId } => {
  const invoked = [...new Set(input.invoke ?? [])]
  const selected = resources.filter((r) => invoked.includes(r.resourceId) && r.access.player)
  const invalid = invoked.find((id) => !selected.some((r) => r.resourceId === id) && !base?.input.invoke?.includes(id))
  if (invalid !== undefined) return { invalid }
  if (!base) {
    const initial = turnDeliveries(resources, selected)
    return {
      deliveries: initial.map((r) =>
        freeze(
          r,
          resident.find((s) => s.resourceId === r.resourceId),
        ),
      ),
      looked: initial.flatMap((r) => r.disclosures),
    }
  }
  const deliveries = [...base.deliveries]
  const added = selected.filter((r) => !r.position && !base.input.invoke?.includes(r.resourceId))
  deliveries.push(
    ...added
      .filter((r) => !deliveries.some((s) => s.resourceId === r.resourceId && s.revision === r.revision))
      .map((r) =>
        freeze(
          r,
          [...resident, ...deliveries].findLast((s) => s.resourceId === r.resourceId),
        ),
      ),
  )
  return { deliveries, looked: [...base.read, ...added.flatMap((r) => r.disclosures)] }
}

export interface PrepareTurnInput {
  readonly execution?: ExecutionMode
  readonly leads?: LookupLeads
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  /** The boundary the turn opens on: none of `path` is its scene, and after a reset none of it can be looked up. */
  readonly boundary: Boundary | undefined
  /** Whether the turn recalls (the plan's `lookup`): the decision model's and the lookup model's choice of lore and
   *  notes. Without it, the turn still takes what the player invoked and what the gate offers, with no call. */
  readonly recall: boolean
  readonly input: Input
  /** What the turn's own steps told before its prose (its act's narrative, the facts its command set down): already
   *  happened when lookup runs, so recall reads the scene the turn stands in, and a turn with no line still recalls. */
  readonly turnNarrative?: readonly string[]
  /** The turn's own prose when it already stands as lookup runs (its command set it down): the scene the turn is, read
   *  as the newest one, the told lines before it, the player's line beside it. */
  readonly turnProse?: string
  /** Outside tools are at hand: with a line or told text, lookup runs even when nothing local qualifies. */
  readonly external?: boolean
  readonly openState: Schema.Json
  readonly pre: Paths
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  /** The notes in force on `path`. */
  readonly notes: Notes
  /** NodeIds currently inside the active narrate window; notes whose turnRefs all lie here are skipped by recall. */
  readonly activeWindowIds?: ReadonlySet<NodeId>
  /** What the story's chronicle keeps of the turns that left that window: where a loop starts looking for one. */
  readonly chronicle?: readonly ChronicleEntry[]
  readonly deliveries: DeliverySnapshot[]
  readonly looked: Disclosure[]
  readonly runGate: (before: readonly Disclosure[]) => {
    readonly offered: readonly Disclosure[]
    readonly disclosures: readonly Disclosure[]
  }
  readonly applyOffers: (deliveries: DeliverySnapshot[], offered: readonly Disclosure[]) => DeliverySnapshot[]
}

/** Where the story stands, as recall reads it: the last scene, then what the turn's own steps told, one interlude with
 *  what the world told since that scene (as the transcript folds steps with no prose); after a boundary, that alone. */
const standingOf = (scene: readonly SceneEntry[], told: readonly string[]): SceneEntry[] => {
  if (!told.length) return [...scene]
  const last = scene.at(-1)
  return last?.kind === "interlude"
    ? [...scene.slice(0, -1), { kind: "interlude", told: [...last.told, ...told] }]
    : [...scene, { kind: "interlude", told }]
}

/** Freeze the same resource IDs for the decision pass, lookup model and sandbox. Player input admits entries
 *  and their unread sections. World narration alone admits only unheld judged faces. Both admit dormant notes. With
 *  outside tools at hand an empty scope is still worth a lookup. */
export const recallable = (
  args: Pick<
    PrepareTurnInput,
    | "execution"
    | "path"
    | "boundary"
    | "recall"
    | "input"
    | "turnNarrative"
    | "turnProse"
    | "external"
    | "resources"
    | "notes"
    | "activeWindowIds"
  > & { readonly history?: boolean },
  held: readonly DeliverySnapshot[],
) => {
  const { input, notes, resources } = args
  const hasInput = filled(input)
  const told = args.turnNarrative?.some((s) => s.trim()) || Boolean(args.turnProse?.trim())
  if (!args.recall || !(hasInput || told))
    return {
      entries: new Set<string>(),
      notes: new Map() as Notes,
      retired: new Set<NodeId>(),
      skipped: !args.recall
        ? "Recall is off."
        : "Nothing to recall from: no player line, note, invocation or told text.",
    }
  const entries = new Set<string>()
  for (const unit of contextLookup(resources, held).units()) {
    if (hasInput || (!unit.resident && unit.judge)) entries.add(unit.resourceId)
    if (hasInput) for (const section of unit.sections ?? []) entries.add(section.resourceId)
  }
  const dormant = dormantNotes(notes, windowOf(args))
  const retired = args.execution === "agent" && args.history !== false ? retiredTurns(args) : new Set<NodeId>()
  return {
    entries,
    notes: dormant,
    retired,
    skipped:
      entries.size || dormant.size || args.external || retired.size
        ? undefined
        : hasInput
          ? "No entry remains to read and no note is dormant outside the window."
          : "Without player input only judged, non-resident entries qualify. None remain and no note is dormant outside the window.",
  }
}

/** What a turn's lookup reads before it asks anything: the lookup over what it may recall (`recallable`), the notes it
 *  may recall, whether it asks a model at all (it may recall something), where the story stands (the transcript's last
 *  scene, what the world's steps told since and what the turn's own told before its prose, as both the decision and the
 *  lookup model read it, not the last prose alone), and its state as the stage reads it. */
const readingOf = (compiledState: CompiledState, args: PrepareTurnInput & { readonly history?: boolean }) => {
  const { path, boundary, input, openState, resources, resident, deliveries } = args
  const told = (args.turnNarrative ?? []).filter((s) => s.trim())
  const prose = args.turnProse?.trim() ? args.turnProse : undefined
  const held = latest([...resident, ...deliveries])
  const can = recallable(args, held)
  const lookup = contextLookup(resources, held, can.entries)
  const queryText = input.text || input.note || ""
  return {
    lookup,
    leads: args.leads?.length && !can.skipped ? checkLeads(lookup, args.leads) : undefined,
    notes: can.notes,
    retired: can.retired,
    skipped: can.skipped,
    queryText,
    standing: prose
      ? [{ kind: "exchange" as const, line: input.text, told, prose }]
      : standingOf(boundary ? [] : lastScene(path), told),
    stateText: compiledState.newsStateText(openState),
  }
}
type Reading = ReturnType<typeof readingOf>

/** The lookup stage's document: what the turn already reads, the state, where the story stands, the directory of the
 *  notes it may recall, and the catalog of what it may still read, judged entries with their criterion. A loop
 *  that may hand over earlier turns reads the chronicle of them too. */
const documentOf = (
  { ask, sources }: Pick<ContextEngineDeps, "ask" | "sources">,
  args: PrepareTurnInput,
  r: Reading,
  told: readonly DeliverySnapshot[],
  codeMode: boolean,
  capabilities?: ReadonlySet<CapabilityPack>,
) =>
  ask(
    args.pre,
    args.input,
    lookupAsk({
      context: told.map(r.lookup.told),
      state: r.stateText,
      agent: args.execution === "agent",
      derived:
        args.execution === "agent" ? (args.pre.derived as Readonly<Record<string, unknown>> | undefined) : undefined,
      history: r.standing,
      hostApi: codeMode
        ? hostApi(
            "lookup",
            {
              history: sources?.history !== false,
              state: sources?.state !== false,
              notes: sources?.notes !== false && r.notes.size > 0,
            },
            capabilities,
          )
        : undefined,
      notes: noteDirectory(r.notes, { grouped: codeMode }),
      external: args.external,
      ...(args.execution === "agent" &&
        sources?.history !== false &&
        readsHistory(capabilities ?? new Set(["history"]), retiredTurns(args)) && {
          pastTurns: true,
          chronicle: args.chronicle,
        }),
      catalog: catalogBlock(r.lookup.catalog(r.queryText, args.execution ?? "direct", r.leads?.suggested)),
    }),
  )

/** The document a turn's lookup sends when no decision model settles it first (the prompt compiler's): none when it
 *  asks no model. */
export const lookupStageDocument =
  (deps: Pick<ContextEngineDeps, "compiledState" | "ask" | "sources">) =>
  (args: PrepareTurnInput, codeMode: boolean) => {
    const r = readingOf(deps.compiledState, { ...args, history: deps.sources?.history !== false })
    return r.skipped === undefined
      ? { document: documentOf(deps, args, r, latest([...args.resident, ...args.deliveries]), codeMode) }
      : { skipped: r.skipped }
  }

export interface PrepareTurnResult {
  readonly deliveries: DeliverySnapshot[]
  readonly recalledNotes: readonly NoteRecallSnapshot[]
  readonly recalledBodies: ReadonlyMap<ObjectId, string>
  /** The outside results the commit picked, in its order. */
  readonly externalEvidence: readonly ExternalEvidence[]
  /** The earlier turns the commit named, oldest first (recalled-history.ts). */
  readonly recalledHistory: readonly NodeId[]
  readonly disclosures: readonly Disclosure[]
  readonly stages: { -readonly [K in StageKey]?: StageRecord }
}

export const makePrepareTurn = (deps: ContextEngineDeps) => {
  const { compiledState, evidence } = deps
  const runStage = dataStageFor(deps)
  const bindRecalled = makeRecalled(deps)

  /** A turn's lookup (the lookup capability): what it delivers, the notes it recalls with their bodies, and what it
   *  disclosed. None when the run was stopped first. A decision pass sends where the story stands only when a judge or a
   *  note reads it (`needsScene`, then `exposure`); the lookup model always reads it. With outside tools at hand only the
   *  lookup model can tell whether they are needed: a settled decision pass is what stands if it fails. */
  return (turn: PrepareTurnInput): Effect.Effect<PrepareTurnResult | undefined, ModelFailure | Rejected, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      const signal = yield* TurnSignalRef
      const { results: outside } = yield* ExternalStageToolsRef
      const args = { ...turn, external: !!outside }
      const {
        path,
        anchorNodeId,
        seed,
        input,
        openState,
        pre,
        resident,
        deliveries: initialDeliveries,
        looked,
        runGate,
        applyOffers,
      } = args

      const deliveries = [...initialDeliveries]
      const stages: { -readonly [K in StageKey]?: StageRecord } = {}

      const role = (router.agents?.() ?? defaultAgents())[agentOfWork("lookup")]
      const hasHistoryCap =
        deps.sources?.history !== false &&
        (!role ||
          openHandle(role, storyGrants("lookup", !!deps.runCodeModeEffect))
            .prepare("lookup", { tools: true })
            .capabilities.has("history"))
      const reading = readingOf(compiledState, { ...args, history: hasHistoryCap })
      const { lookup, notes: recallNotes, standing } = reading
      const needsHistoryLookup = reading.retired.size > 0
      const noteList = [...recallNotes.values()]
      // Snapshot the recallable notes' bodies from CAS before any async LLM call so a concurrent background dream
      // rewriting/GC-ing blobs cannot drop a recalled body before this turn lands.
      const noteBodies = noteList.length ? evidence.readNoteBodies(noteList.map((n) => n.bodyHash)) : undefined

      const snapshotNotes = (keys: readonly string[]): NoteRecallSnapshot[] => {
        const out: NoteRecallSnapshot[] = []
        const seen = new Set<string>()
        for (const raw of keys) {
          const key = cleanKey(raw)
          if (seen.has(key)) continue
          const meta = recallNotes.get(key)
          if (!meta) continue
          seen.add(key)
          out.push({
            key: meta.key,
            summary: meta.summary,
            bodyHash: meta.bodyHash,
            turnRefs: meta.turnRefs,
          })
          if (out.length >= TOP) break
        }
        return out
      }

      // All evaluation and slow-stage validation are pure. Only this exit delivers resources and notes.
      const commitValidatedOnce = (
        selection: ValidatedSelection,
        { external = [], history = [] }: Partial<Pick<LookupPick, "external" | "history">> = {},
      ) =>
        Effect.sync(() => {
          if (signal.stopped()) return undefined
          if (selection.deliverIds.length) {
            const result = lookup.read(selection.deliverIds)
            if (!result.ok) throw new Error(`lookup invariant violated on validated selection: ${result.message}`)
            deliveries.push(...lookup.delivered)
            looked.push(...lookup.disclosures)
          }
          const gate = runGate(looked)
          const bound = bindRecalled(snapshotNotes(selection.noteKeys), noteBodies)
          return {
            deliveries: applyOffers(deliveries, gate.offered),
            recalledNotes: bound.recalledNotes,
            recalledBodies: bound.recalledBodies,
            externalEvidence: external,
            recalledHistory: history,
            disclosures: gate.disclosures,
            stages,
          }
        })

      if (reading.skipped !== undefined) return yield* commitValidatedOnce(EMPTY_SELECTION)

      let decider: Decided | undefined
      let decisionFailed = false
      let noQuestions = false
      let fastFallback = EMPTY_SELECTION
      const labelsForSelection = (batch: LookupQuestionBatch, selection: ValidatedSelection) => [
        ...batch.asked.filter((item) => selection.markedIds.has(item.resourceId)).map((item) => item.label),
        ...batch.askedNotes.filter((item) => selection.markedNotes.has(item.key)).map((item) => item.label),
      ]
      const fastStep = Effect.gen(function* () {
        decider = yield* Effect.result(router.decision("lookup"))
        if (decider._tag === "Failure") {
          decisionFailed = true
          yield* router.decide("lookup", "", {}, () => ({ lines: [] }), {
            agent: decisionAgent("lookup", router.agents?.()),
            decided: decider,
          })
          return undefined
        }
        if (!decider.success) return undefined
        const invokedIds = new Set(input.invoke ?? [])
        const batch = buildLookupQuestions({
          scene: standing.map(sceneText).join("\n\n"),
          input,
          invoked: latest([...resident, ...initialDeliveries])
            .filter((item) => invokedIds.has(item.resourceId))
            .map(({ resourceId, title, text }) => ({ resourceId, title, text })),
          hasInput: filled(input),
          units: lookup.retrievalUnits(),
          evidence: reading.leads?.evidence,
          notes: noteList,
        })
        if ("skipped" in batch) {
          noQuestions = batch.skipped === "no-questions"
          return undefined
        }
        return yield* router.decide(
          "lookup",
          batch.state,
          batch.questions,
          (answers) => {
            const plan = evaluateLookupPlan(answers, batch, lookup.planDeliveries)
            if (plan.kind === "settled" && !outside)
              return {
                lines: [...plan.lines],
                value: plan.selection,
                delivered: labelsForSelection(batch, plan.selection),
              }
            fastFallback = plan.kind === "settled" ? plan.selection : plan.fallback
            const fallback = labelsForSelection(batch, fastFallback)
            return { lines: [...plan.lines], ...(fallback.length && { fallback }) }
          },
          {
            agent: decisionAgent("lookup", router.agents?.()),
            decided: decider,
            exposure: batch.needsScene ? "full" : undefined,
            onError: () => {
              decisionFailed = true
            },
          },
        )
      })
      const fast = yield* untilStop(signal, Effect.result(fastStep))
      if (Option.isNone(fast)) return undefined
      // A fast-path failure is traced on its decision call. The slow lookup still gets its chance to succeed.
      if (fast.value._tag === "Success" && fast.value.success) return yield* commitValidatedOnce(fast.value.success)
      if (noQuestions && !outside && !needsHistoryLookup) return yield* commitValidatedOnce(EMPTY_SELECTION)

      const remembered = memoryEpoch(path, args.boundary)
      const llmStep = Effect.gen(function* () {
        const messages = (caps?: ReadonlySet<CapabilityPack>) =>
          documentOf(
            deps,
            { ...args, execution: caps ? "agent" : "direct" },
            reading,
            latest([...resident, ...deliveries]),
            !!caps?.has("sandbox"),
            caps,
          )
        return yield* runStage({
          execution: args.execution,
          phase: "lookup",
          seed,
          messages,
          host: {
            anchorNodeId,
            ...(deps.sources?.history !== false && {
              anchorPath: path,
              transcript: remembered,
            }),
            activeWindowIds: args.activeWindowIds,
            state: deps.sources?.state === false ? undefined : openState,
            compiled: compiledState,
            ...(deps.settleTurn && { settleTurn: deps.settleTurn }),
            derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
            notes: recallNotes.size && deps.sources?.notes !== false ? recallNotes : undefined,
            lookup,
          },
          decided: decisionFailed ? "off" : decider,
          ...lookupCommit(lookup, recallNotes, outside, {
            remembered: new Set(remembered.map((t) => t.id)),
            retired: deps.sources?.history === false ? new Set() : retiredTurns(args),
          }),
          direct: () => Effect.succeed(messages()),
        })
      })

      const done = yield* untilStop(signal, Effect.result(llmStep))
      if (Option.isNone(done)) return undefined
      if (done.value._tag === "Failure") {
        const failure = failed(done.value.failure)
        if (failure.code === "protocol-conflict") return yield* Effect.fail(done.value.failure)
        stages.lookup = failure
        return yield* commitValidatedOnce(fastFallback)
      }
      return yield* commitValidatedOnce(done.value.success.selection, done.value.success)
    })
}
