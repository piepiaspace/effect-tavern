// Unified pre-turn decision funnel (`prepareTurn`):
// 1. 0-LLM pre-checks (BoundDecision lookup + gate offers) -> needLookup
// 2. 0ms pass-through when !needLookup
// 3. One lookup stage with optional read-only probes before submission
// Nothing here writes a direction: the player's line and note lead the turn, and off-stage material is reference.
import { modelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Option, Schema } from "effect"
import {
  AGENT_CATALOG_CHARS,
  catalogBlock,
  contextLookup,
  freeze,
  latest,
  turnDeliveries,
  type DeliverySnapshot,
  type Resource,
} from "../context.ts"
import { lookupQuestions, lookupSelect, TOP } from "../decision.ts"
import type { NodeId, ResourceId } from "../ids.ts"
import type { Input, Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import { ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { State as Paths } from "../cond.ts"
import { hostApi } from "./prompts.ts"
import type { Decided } from "../pipeline/calls.ts"
import { failed } from "../stage-state.ts"
import { untilStop } from "../pipeline/signal.ts"
import { lookupAsk, sceneText, type SceneEntry } from "../request.ts"
import type { StageKey, StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import type { CompiledState } from "../state.ts"
import { noteDirectory } from "./notes-host.ts"
import { cleanKey, dormantNotes, type NoteMeta, type NoteRecallSnapshot, type Notes } from "./notes.ts"
import type { ExecutionMode } from "../plan.ts"
import type { CommitCheck } from "../stage-execution.ts"
import { dataStageFor } from "./data-stage.ts"
import { lastScene, type ContextEngineDeps } from "./shared.ts"

const LookupOutput = Schema.Struct({
  deliver: Schema.Array(Schema.String),
  recallNotes: Schema.optionalKey(Schema.Array(Schema.String)),
})

const MAX_DECISION_NOTES = 64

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
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  readonly boundary: boolean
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
  readonly openState: Schema.Json
  readonly pre: Paths
  readonly resources: readonly Resource[]
  readonly resident: readonly DeliverySnapshot[]
  /** The notes in force on `path`. */
  readonly notes: Notes
  /** NodeIds currently inside the active narrate window; notes whose turnRefs all lie here are skipped by recall. */
  readonly activeWindowIds?: ReadonlySet<NodeId>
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

/** What a turn may recall on its own, settled before any model is asked and whichever then answers (a decision model,
 *  the lookup model, its sandbox, none): nothing when it does not recall, or when neither the player nor its own steps
 *  said anything; else the entries still to read (under a line every one; with none only the judged ones, whose
 *  criterion reads the scene, a plain entry being asked whether the line names it) and the notes dormant outside its
 *  window. What the player invoked and what the gates offer are not recall and never pass through it. */
export const recallable = (
  args: Pick<
    PrepareTurnInput,
    "path" | "boundary" | "recall" | "input" | "turnNarrative" | "turnProse" | "resources" | "notes" | "activeWindowIds"
  >,
  held: readonly DeliverySnapshot[],
) => {
  const { path, boundary, input, notes, activeWindowIds, resources } = args
  const hasInput = Boolean(input.text.trim() || input.note?.trim() || input.invoke?.length)
  const told = args.turnNarrative?.some((s) => s.trim()) || Boolean(args.turnProse?.trim())
  if (!args.recall || !(hasInput || told))
    return {
      entries: new Set<string>(),
      notes: new Map() as Notes,
      skipped: !args.recall
        ? "Recall is off."
        : "Nothing to recall from: no player line, note, invocation or told text.",
    }
  const units = contextLookup(resources, held).units()
  const entries = new Set(units.filter((u) => hasInput || (!u.resident && u.judge)).map((u) => u.resourceId))
  const dormant = dormantNotes(notes, activeWindowIds ?? new Set(boundary ? [] : path.map((t) => t.id)))
  return {
    entries,
    notes: dormant,
    skipped:
      entries.size || dormant.size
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
const readingOf = (compiledState: CompiledState, args: PrepareTurnInput) => {
  const { path, boundary, input, openState, resources, resident, deliveries } = args
  const told = (args.turnNarrative ?? []).filter((s) => s.trim())
  const prose = args.turnProse?.trim() ? args.turnProse : undefined
  const held = latest([...resident, ...deliveries])
  const can = recallable(args, held)
  return {
    lookup: contextLookup(resources, held, can.entries),
    notes: can.notes,
    skipped: can.skipped,
    queryText: input.text || input.note || "",
    standing: prose
      ? [{ kind: "exchange" as const, line: input.text, told, prose }]
      : standingOf(boundary ? [] : lastScene(path), told),
    stateText: compiledState.newsStateText(openState),
  }
}
type Reading = ReturnType<typeof readingOf>

/** The lookup stage's document: what the turn already reads, the state, where the story stands, the directory of the
 *  notes it may recall, and the catalog of what it may still read, judged entries with their criterion. */
const documentOf = (
  { ask, sources }: Pick<ContextEngineDeps, "ask" | "sources">,
  args: PrepareTurnInput,
  r: Reading,
  told: readonly DeliverySnapshot[],
  codeMode: boolean,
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
      hostApi: codeMode ? hostApi("lookup", sources) : undefined,
      notes: noteDirectory(r.notes, { grouped: codeMode }),
      catalog: catalogBlock(r.lookup.catalog(r.queryText, codeMode ? AGENT_CATALOG_CHARS : undefined)),
    }),
  )

/** The document a turn's lookup sends when no decision model settles it first (the prompt compiler's): none when it
 *  asks no model. */
export const lookupStageDocument =
  (deps: Pick<ContextEngineDeps, "compiledState" | "ask" | "sources">) =>
  (args: PrepareTurnInput, codeMode: boolean) => {
    const r = readingOf(deps.compiledState, args)
    return r.skipped === undefined
      ? { document: documentOf(deps, args, r, latest([...args.resident, ...args.deliveries]), codeMode) }
      : { skipped: r.skipped }
  }

export interface PrepareTurnResult {
  readonly deliveries: DeliverySnapshot[]
  readonly recalledNotes: readonly NoteRecallSnapshot[]
  readonly recalledBodies: ReadonlyMap<ObjectId, string>
  readonly disclosures: readonly Disclosure[]
  readonly stages: { -readonly [K in StageKey]?: StageRecord }
}

export interface Recalled {
  readonly recalledNotes: readonly NoteRecallSnapshot[]
  readonly recalledBodies: ReadonlyMap<ObjectId, string>
}

/** Recalled notes with their bodies (`preloaded` first, the story's store for the rest); a note whose body is gone is
 *  left out. */
export const makeRecalled =
  ({ evidence }: Pick<ContextEngineDeps, "evidence">) =>
  (snapshots: readonly NoteRecallSnapshot[], preloaded?: ReadonlyMap<ObjectId, string>): Recalled => {
    if (!snapshots.length) return { recalledNotes: [], recalledBodies: new Map() }
    const bodies = new Map<ObjectId, string>()
    const missing: ObjectId[] = []
    for (const n of snapshots) {
      const hit = preloaded?.get(n.bodyHash)
      if (hit !== undefined) bodies.set(n.bodyHash, hit)
      else if (!bodies.has(n.bodyHash)) missing.push(n.bodyHash)
    }
    if (missing.length) {
      for (const [hash, body] of evidence.readNoteBodies(missing)) bodies.set(hash, body)
    }
    const kept = snapshots.filter((n) => bodies.has(n.bodyHash))
    return { recalledNotes: kept, recalledBodies: bodies }
  }

export const makePrepareTurn = (deps: ContextEngineDeps) => {
  const { compiledState, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const runStage = dataStageFor(deps)
  const bindRecalled = makeRecalled(deps)

  /** A turn's lookup (the lookup capability): what it delivers, the notes it recalls with their bodies, and what it
   *  disclosed. None when the run was stopped first. A decision pass sends where the story stands only when a judge or a
   *  note reads it (`needsScene`, then `exposure`); the lookup model always reads it. */
  return (args: PrepareTurnInput): Effect.Effect<PrepareTurnResult | undefined, ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      const signal = yield* TurnSignalRef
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

      let deliveries = [...initialDeliveries]
      const stages: { -readonly [K in StageKey]?: StageRecord } = {}

      const reading = readingOf(compiledState, args)
      const { lookup, notes: recallNotes, queryText, standing } = reading
      const noteList = [...recallNotes.values()]
      // Snapshot the recallable notes' bodies from CAS before any async LLM call so a concurrent background dream
      // rewriting/GC-ing blobs cannot drop a recalled body before this turn lands.
      const noteBodies = noteList.length ? evidence.readNoteBodies(noteList.map((n) => n.bodyHash)) : undefined

      const recalledKeys: string[] = []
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

      // ── Phase 1: 0-LLM pre-checks (BoundDecision lookup + gate offers) ──
      let decider: Decided | undefined
      let needLookup = false
      let decisionFailed = false
      if (reading.skipped === undefined) {
        const scene = standing.map(sceneText).join("\n\n")
        const pass = (
          units: ReturnType<typeof lookup.units>,
          passNotes: readonly NoteMeta[],
          settles: boolean,
          semantic: boolean,
          d: Decided,
        ) => {
          const q = lookupQuestions({ scene, input, units, notes: passNotes })
          return router.decide(
            "lookup",
            q.state,
            q.questions,
            (answers) => {
              const s = lookupSelect(answers, units, passNotes)
              const r = s.ids && lookup.read(s.ids)
              if (!r || !r.ok) return { lines: s.lines.map(({ read: _read, ...l }) => l) }
              // a judge the pass settled against is not the lookup model's to open again
              lookup.close(q.asked.flatMap((u) => (u.judge && !s.ids!.includes(u.resourceId) ? [u.resourceId] : [])))
              if (s.noteKeys?.length) recalledKeys.push(...s.noteKeys)
              const delivered = [
                ...(s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []),
                ...(s.noteKeys?.map((k) => q.askedNotes.find((n) => n.key === k)!.label) ?? []),
              ]
              return {
                lines: s.lines,
                ...(settles &&
                  !(
                    args.execution === "agent" && r.value.some((item) => "sections" in item && item.sections?.length)
                  ) && {
                    value: delivered,
                  }),
                delivered,
              }
            },
            {
              semantic,
              decided: d,
              exposure: q.needsScene ? "full" : undefined,
              onError: () => {
                decisionFailed = true
              },
            },
          )
        }
        const preLookup = Effect.gen(function* () {
          decider = yield* Effect.result(router.decision("lookup"))
          const llm = decider._tag === "Success" && decider.success?.mode === "llm"
          const firstView = lookup.catalog(queryText)
          const units = lookup.units()
          const judged = units.filter((u) => u.judge)
          const settled =
            !llm && firstView.complete && noteList.length <= MAX_DECISION_NOTES
              ? yield* pass(firstView.units, noteList, true, false, decider)
              : judged.length
                ? yield* pass(judged, [], judged.length === units.length && noteList.length === 0, true, decider)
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

      // ── Phase 2: 0ms zero-call pass-through ──
      if (!needLookup) {
        deliveries = applyOffers(deliveries, preGate.offered)
        const bound = bindRecalled(snapshotNotes(recalledKeys), noteBodies)
        return {
          deliveries,
          recalledNotes: bound.recalledNotes,
          recalledBodies: bound.recalledBodies,
          disclosures: preGate.disclosures,
          stages,
        }
      }

      // ── Phase 3: one lookup stage choosing what to deliver ──

      const llmStep = Effect.gen(function* () {
        const model = yield* router.modelFor("lookup")
        const messages = (codeMode: boolean) =>
          documentOf(deps, args, reading, latest([...resident, ...deliveries]), codeMode)
        const validateCommit = (val: typeof LookupOutput.Type): CommitCheck<typeof LookupOutput.Type> => {
          const deliver = [...new Set(val.deliver)]
          const check = lookup.planDeliveries(deliver)
          if (!check.ok) return { ok: false, message: check.message }
          const keys = [...new Set((val.recallNotes ?? []).map(cleanKey))]
          if (keys.length > TOP)
            return { ok: false, message: `\`recallNotes\` may recall at most ${TOP} notes per turn` }
          for (const key of keys)
            if (!recallNotes.has(key)) return { ok: false, message: `"${key}": not a note in <notes>` }
          return { ok: true, value: { deliver, ...(keys.length && { recallNotes: keys }) } }
        }
        const result = yield* runStage({
          execution: args.execution,
          phase: "lookup",
          model,
          seed,
          messages: messages(hasSandbox && args.execution === "agent"),
          host: {
            anchorNodeId,
            anchorPath: deps.sources?.history === false ? undefined : path,
            activeWindowIds: args.activeWindowIds,
            state: deps.sources?.state === false ? undefined : openState,
            compiled: compiledState,
            ...(deps.settleTurn && { settleTurn: deps.settleTurn }),
            derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
            notes: deps.sources?.notes === false ? undefined : recallNotes,
            lookup,
          },
          decided: decisionFailed ? "off" : decider,
          schema: LookupOutput,
          validateCommit,
          direct: () => Effect.succeed(messages(false)),
        })
        const res = lookup.read(result.deliver)
        if (!res.ok) return yield* modelError(new Error(res.message))
        if (result.recallNotes) recalledKeys.push(...result.recallNotes)
      })

      const beforeDelivered = lookup.delivered.length
      const beforeDisclosures = lookup.disclosures.length
      const done = yield* untilStop(signal, Effect.result(llmStep))
      if (Option.isNone(done)) return undefined
      if (done.value._tag === "Failure") {
        const failure = failed(done.value.failure)
        if (failure.code === "protocol-conflict") return yield* Effect.fail(done.value.failure)
        stages.lookup = failure
      }

      if (lookup.delivered.length > beforeDelivered) deliveries.push(...lookup.delivered.slice(beforeDelivered))
      if (lookup.disclosures.length > beforeDisclosures) looked.push(...lookup.disclosures.slice(beforeDisclosures))
      const gate = lookup.disclosures.length > beforeDisclosures ? runGate(looked) : preGate
      deliveries = applyOffers(deliveries, gate.offered)

      const bound = bindRecalled(snapshotNotes(recalledKeys), noteBodies)
      return {
        deliveries,
        recalledNotes: bound.recalledNotes,
        recalledBodies: bound.recalledBodies,
        disclosures: gate.disclosures,
        stages,
      }
    })
}
