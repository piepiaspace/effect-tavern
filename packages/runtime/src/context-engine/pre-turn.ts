// Unified pre-turn decision funnel (`prepareTurn`):
// 1. 0-LLM pre-checks (BoundDecision lookup + gate offers) -> needLookup
// 2. 0ms pass-through when !needLookup
// 3. One lookup stage with optional read-only probes before submission
// Nothing here writes a direction: the player's line and note lead the turn, and off-stage material is reference.
import { modelError } from "@effect-tavern/provider"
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
import { lookupQuestions, lookupSelect, TOP } from "../decision.ts"
import { epoch } from "../projection.ts"
import type { NodeId, ResourceId } from "../ids.ts"
import { prose as proseOf, type Input, type Turn } from "../journal.ts"
import type { Disclosure } from "../lore.ts"
import { ModelRouter, TurnSignalRef, type ModelFailure } from "../capabilities/env.ts"
import type { State as Paths } from "../cond.ts"
import type { OffstageAsk } from "../capabilities/prompt.ts"
import type { Decided } from "../pipeline/calls.ts"
import { failed } from "../pipeline/scene.ts"
import { untilStop } from "../pipeline/signal.ts"
import { lookupAsk } from "../request.ts"
import type { StageKey, StageRecord } from "../stage-state.ts"
import type { ObjectId } from "../storage.ts"
import { noteDirectory } from "./notes-host.ts"
import { cleanKey, dormantNotes, type NoteMeta, type NoteRecallSnapshot, type Notes } from "./notes.ts"
import { sandboxSessionFor, type CommitCheck } from "./sandbox-session.ts"
import { recentScenes, type ContextEngineDeps } from "./shared.ts"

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

/** The lookup stage's document: what the turn already reads, the state, the last scene, the dormant notes'
 *  directory, and the catalog of what may still be read. */
const lookupDocument = (o: {
  readonly ask: OffstageAsk
  readonly pre: Paths
  readonly input: Input
  readonly told: readonly DeliverySnapshot[]
  readonly lookup: ReturnType<typeof contextLookup>
  readonly state: string | undefined
  readonly history: readonly { input: string; prose: string }[]
  readonly dormant: Notes
  readonly queryText: string
  readonly includeJudge: boolean
  readonly codeMode: boolean
}) =>
  o.ask(
    o.pre,
    o.input,
    lookupAsk({
      context: o.told.map(o.lookup.told),
      state: o.state,
      derived: o.codeMode ? (o.pre.derived as Readonly<Record<string, unknown>> | undefined) : undefined,
      history: o.history,
      codeMode: o.codeMode,
      notes: noteDirectory(o.dormant, { grouped: o.codeMode }),
      catalog: catalogBlock(o.lookup.catalog(o.queryText, { includeJudge: o.includeJudge }), {
        includeJudge: o.includeJudge,
      }),
    }),
  )

export interface PrepareTurnInput {
  readonly path: readonly Turn[]
  readonly anchorNodeId: NodeId | null
  readonly seed: number
  readonly boundary: boolean
  readonly reused: boolean
  /** Whether the turn recalls (the plan's `lookup`): the decision model's and the lookup model's choice of lore and
   *  notes. Without it, the turn still takes what the player invoked and what the gate offers, with no call. */
  readonly recall: boolean
  readonly input: Input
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
  readonly baseRecalledNotes?: readonly NoteRecallSnapshot[]
  readonly runGate: (before: readonly Disclosure[]) => {
    readonly offered: readonly Disclosure[]
    readonly disclosures: readonly Disclosure[]
  }
  readonly applyOffers: (deliveries: DeliverySnapshot[], offered: readonly Disclosure[]) => DeliverySnapshot[]
}

export interface PrepareTurnResult {
  readonly deliveries: DeliverySnapshot[]
  readonly recalledNotes: readonly NoteRecallSnapshot[]
  readonly recalledBodies: ReadonlyMap<ObjectId, string>
  readonly disclosures: readonly Disclosure[]
  readonly stages: { -readonly [K in StageKey]?: StageRecord }
}

export const makePrepareTurn = (deps: ContextEngineDeps) => {
  const { compiledState, ask, evidence, runCodeModeEffect } = deps
  const hasSandbox = Boolean(runCodeModeEffect)
  const sandbox = sandboxSessionFor(deps)

  /** A turn's lookup (the lookup capability): what it delivers, the notes it recalls with their bodies, and what it
   *  disclosed. None when the run was stopped first. A lookup pass sends the last scene whole (`exposure`). */
  return (args: PrepareTurnInput): Effect.Effect<PrepareTurnResult | undefined, ModelFailure, ModelRouter> =>
    Effect.gen(function* () {
      const router = yield* ModelRouter
      const signal = yield* TurnSignalRef
      const {
        path,
        anchorNodeId,
        seed,
        boundary,
        reused,
        recall,
        input,
        openState,
        pre,
        resources,
        resident,
        notes,
        activeWindowIds,
        deliveries: initialDeliveries,
        looked,
        baseRecalledNotes,
        runGate,
        applyOffers,
      } = args

      let deliveries = [...initialDeliveries]
      const stages: { -readonly [K in StageKey]?: StageRecord } = {}

      const bindRecalled = (
        snapshots: readonly NoteRecallSnapshot[],
        preloaded?: ReadonlyMap<ObjectId, string>,
      ): {
        readonly recalledNotes: readonly NoteRecallSnapshot[]
        readonly recalledBodies: ReadonlyMap<ObjectId, string>
      } => {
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

      if (reused) {
        const bound = bindRecalled(baseRecalledNotes ?? [])
        return {
          deliveries,
          recalledNotes: bound.recalledNotes,
          recalledBodies: bound.recalledBodies,
          disclosures: looked,
          stages,
        }
      }

      const hasInput = Boolean(input.text || input.note || input.invoke?.length)
      const lookup = contextLookup(resources, latest([...resident, ...deliveries]))
      const windowIds = activeWindowIds ?? new Set(boundary ? [] : path.map((t) => t.id))
      const dormant = dormantNotes(notes, windowIds)
      const dormantList = [...dormant.values()]
      // Snapshot dormant note bodies from CAS before any async LLM call so a concurrent background dream
      // rewriting/GC-ing blobs cannot drop a recalled body before this turn lands.
      const dormantBodies = dormantList.length ? evidence.readNoteBodies(dormantList.map((n) => n.bodyHash)) : undefined
      const visibleState = compiledState.isEmpty ? undefined : compiledState.visibleState(openState)
      const visibleStateText = compiledState.newsStateText(openState)
      const queryText = input.text || input.note || ""

      const recalledKeys: string[] = []
      const snapshotNotes = (keys: readonly string[]): NoteRecallSnapshot[] => {
        const out: NoteRecallSnapshot[] = []
        const seen = new Set<string>()
        for (const raw of keys) {
          const key = cleanKey(raw)
          if (seen.has(key)) continue
          const meta = notes.get(key)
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
      let judgesEvaluated = false
      let decisionFailed = false
      if (recall && hasInput && (lookup.readable().length > 0 || dormantList.length > 0)) {
        const scene = !boundary && path.length ? proseOf(path.at(-1)!) : ""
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
              judgesEvaluated = true
              if (s.noteKeys?.length) recalledKeys.push(...s.noteKeys)
              const delivered = [
                ...(s.ids?.map((id) => q.asked.find((u) => u.resourceId === id)!.label) ?? []),
                ...(s.noteKeys?.map((k) => q.askedNotes.find((n) => n.key === k)!.label) ?? []),
              ]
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
              exposure: scene ? "full" : undefined,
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
            !llm && firstView.complete && dormantList.length <= MAX_DECISION_NOTES
              ? yield* pass(firstView.units, dormantList, true, false, decider)
              : judged.length
                ? yield* pass(judged, [], judged.length === units.length && dormantList.length === 0, true, decider)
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
        const bound = bindRecalled(snapshotNotes(recalledKeys), dormantBodies)
        return {
          deliveries,
          recalledNotes: bound.recalledNotes,
          recalledBodies: bound.recalledBodies,
          disclosures: preGate.disclosures,
          stages,
        }
      }

      // ── Phase 3: one lookup stage choosing what to deliver ──
      const history = boundary ? [] : recentScenes(epoch(path)).slice(-1)

      const llmStep = Effect.gen(function* () {
        const includeJudge = !judgesEvaluated
        const model = yield* router.modelFor("lookup")
        const messages = (codeMode: boolean) =>
          lookupDocument({
            ask,
            pre,
            input,
            told: latest([...resident, ...deliveries]),
            lookup,
            state: visibleStateText,
            history,
            dormant,
            queryText,
            includeJudge,
            codeMode,
          })
        const validateCommit = (val: typeof LookupOutput.Type): CommitCheck<typeof LookupOutput.Type> => {
          const deliver = [...new Set(val.deliver)]
          const check = lookup.planDeliveries(deliver)
          if (!check.ok) return { ok: false, message: check.message }
          const recallNotes = [...new Set((val.recallNotes ?? []).map(cleanKey))]
          if (recallNotes.length > TOP)
            return { ok: false, message: `\`recallNotes\` may recall at most ${TOP} notes per turn` }
          for (const key of recallNotes) if (!notes.has(key)) return { ok: false, message: `unknown note key "${key}"` }
          return { ok: true, value: { deliver, ...(recallNotes.length && { recallNotes }) } }
        }
        const result = yield* sandbox({
          phase: "lookup",
          model,
          seed,
          messages: messages(true),
          host: {
            anchorNodeId,
            anchorPath: path,
            state: visibleState ?? {},
            initialState: compiledState.initial,
            projectState: compiledState.visibleState,
            derived: (pre.derived as Readonly<Record<string, unknown>> | undefined) ?? {},
            notes,
            lookup,
          },
          decided: decisionFailed ? "off" : decider,
          schema: LookupOutput,
          validateCommit,
          fallback: () => Effect.succeed(messages(false)),
        })
        const res = lookup.read(result.deliver)
        if (!res.ok) return yield* modelError(new Error(res.message))
        if (result.recallNotes) recalledKeys.push(...result.recallNotes)
      })

      const beforeDelivered = lookup.delivered.length
      const beforeDisclosures = lookup.disclosures.length
      const done = yield* untilStop(signal, Effect.result(llmStep))
      if (Option.isNone(done)) return undefined
      if (done.value._tag === "Failure") stages.lookup = failed(done.value.failure)

      if (lookup.delivered.length > beforeDelivered) deliveries.push(...lookup.delivered.slice(beforeDelivered))
      if (lookup.disclosures.length > beforeDisclosures) looked.push(...lookup.disclosures.slice(beforeDisclosures))
      const gate = lookup.disclosures.length > beforeDisclosures ? runGate(looked) : preGate
      deliveries = applyOffers(deliveries, gate.offered)

      const bound = bindRecalled(snapshotNotes(recalledKeys), dormantBodies)
      return {
        deliveries,
        recalledNotes: bound.recalledNotes,
        recalledBodies: bound.recalledBodies,
        disclosures: gate.disclosures,
        stages,
      }
    })
}
