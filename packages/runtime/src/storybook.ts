// External Storybook topology contract (Ink Knot & Divert / Storylet skeleton, #343).
// Authored externally (.storybook.yaml / .storybook.json), statically validated on import and by `tavern card check`.
import { Schema } from "effect"
import { Cond, expandState, holds, namespaceOf, reads, type State as Paths } from "./cond.ts"
import { expand, type Names } from "./names.ts"
import { mergeKnotPolicies, PipelinePolicy } from "./plan.ts"
import { applyPatch, fieldMeta, type CompiledState, type JsonPatchOp } from "./state.ts"

export const KnotId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_\-\u4e00-\u9fff]{1,64}$/u))
export type KnotId = typeof KnotId.Type

export const KnotKind = Schema.Literals(["start", "beat", "end"])
export type KnotKind = typeof KnotKind.Type

export const Divert = Schema.Struct({
  to: KnotId,
  /** Deterministic gate over card.state, events, and card.logic.derive (/derived/*); 0 LLM cost. */
  when: Schema.optionalKey(Cond),
  /** Semantic transition criterion evaluated post-turn (looking backward at the completed <scene>). */
  cue: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "Post-turn yes/no condition evaluated over the settled <scene> and <input>. Fires the divert only on a clear yes (p > HI).",
    }),
  ),
})
export type Divert = typeof Divert.Type

export const StorybookKnot = Schema.Struct({
  id: KnotId,
  kind: KnotKind,
  title: Schema.String,
  /** In-situ scene situation / NPC agenda brief projected into Zone 4 while this knot is active. */
  brief: Schema.String,
  /** Optional extra gate: an active knot projects into Zone 4 only while `when` holds. */
  when: Schema.optionalKey(Cond),
  /** Outgoing edges (required for non-end knots; at least one path must lead to an end knot). */
  diverts: Schema.optionalKey(Schema.Array(Divert)),
  /** Stage switches while this knot is active, over the card's `pipeline` (plan.ts). Knots active together may not
   *  declare opposite values for one stage. */
  pipeline: Schema.optionalKey(PipelinePolicy),
})
export type StorybookKnot = typeof StorybookKnot.Type

export const StorybookSpec = Schema.Struct({
  knots: Schema.Array(StorybookKnot),
})
export type StorybookSpec = typeof StorybookSpec.Type

export const decodeStorybook = Schema.decodeUnknownSync(StorybookSpec)

export interface StorybookDiagnostic {
  readonly rule: "storybook-graph" | "knot-pipeline-conflict"
  readonly level: "error"
  readonly path: string
  readonly message: string
  readonly hint?: string
}

/** Static topology validation for a StorybookSpec:
 *  1. >= 2 knots, at least one `start` and one `end`, unique ids, non-empty title/brief/cue.
 *  2. Every `divert.to` targets a declared knot id.
 *  3. Every knot is reachable from at least one `start` knot (no islands).
 *  4. Every non-`end` knot has a directed path to at least one `end` knot (no dead-ends or inescapable cycles). */
export const checkStorybook = (spec: StorybookSpec): StorybookDiagnostic[] => {
  const out: StorybookDiagnostic[] = []
  const err = (path: string, message: string, hint?: string) =>
    out.push({ rule: "storybook-graph", level: "error", path, message, ...(hint && { hint }) })

  if (spec.knots.length < 2) {
    err("storybook.knots", "storybook must declare at least 2 knots (a start and an end)")
  }

  const byId = new Map<string, StorybookKnot>()
  const starts: string[] = []
  const ends: string[] = []

  spec.knots.forEach((k, i) => {
    const at = `storybook.knots[${i}]`
    if (byId.has(k.id)) {
      err(`${at}.id`, `duplicate knot id "${k.id}"`)
    } else {
      byId.set(k.id, k)
    }
    if (k.kind === "start") starts.push(k.id)
    if (k.kind === "end") ends.push(k.id)
    if (!k.title.trim()) err(`storybook.knots.${k.id}.title`, `knot "${k.id}" has an empty title`)
    if (!k.brief.trim()) err(`storybook.knots.${k.id}.brief`, `knot "${k.id}" has an empty brief`)
    if (k.kind === "end" && k.diverts?.length) {
      err(`storybook.knots.${k.id}.diverts`, `end knot "${k.id}" cannot declare diverts`)
    } else {
      ;(k.diverts ?? []).forEach((d, j) => {
        if (d.cue !== undefined && !d.cue.trim()) {
          err(`storybook.knots.${k.id}.diverts[${j}].cue`, `divert cue on "${k.id}" is empty`)
        }
      })
    }
  })

  if (!starts.length) err("storybook.knots", 'storybook needs at least one knot with kind "start"')
  if (!ends.length) err("storybook.knots", 'storybook needs at least one knot with kind "end"')

  const adj = new Map<string, string[]>()
  const rev = new Map<string, string[]>()
  for (const id of byId.keys()) {
    adj.set(id, [])
    rev.set(id, [])
  }

  for (const k of byId.values()) {
    if (k.kind === "end") continue
    ;(k.diverts ?? []).forEach((d, j) => {
      if (!byId.has(d.to)) {
        err(`storybook.knots.${k.id}.diverts[${j}].to`, `divert target "${d.to}" does not exist`)
        return
      }
      adj.get(k.id)!.push(d.to)
      rev.get(d.to)!.push(k.id)
    })
  }

  const reachableFrom = (seeds: readonly string[], edges: ReadonlyMap<string, readonly string[]>) => {
    const visited = new Set<string>(seeds)
    const queue = [...seeds]
    while (queue.length) {
      const cur = queue.shift()!
      for (const next of edges.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next)
          queue.push(next)
        }
      }
    }
    return visited
  }

  // Forward reachability from all start knots
  if (starts.length) {
    const reachable = reachableFrom(starts, adj)
    for (const k of byId.values()) {
      if (!reachable.has(k.id)) {
        err(
          `storybook.knots.${k.id}`,
          `knot "${k.id}" is not reachable from any start knot`,
          "add a divert to it or remove it",
        )
      }
    }
  }

  // Reverse reachability from all end knots (every non-end knot must be able to reach an end)
  if (ends.length) {
    const canEnd = reachableFrom(ends, rev)
    for (const k of byId.values()) {
      if (k.kind !== "end" && !canEnd.has(k.id)) {
        err(
          `storybook.knots.${k.id}`,
          `knot "${k.id}" has no path to any end knot`,
          "add a divert leading toward an end knot to avoid a dead end",
        )
      }
    }
  }

  return out
}

/** Initial active knot ids: all knots with `kind === "start"`. */
export const startKnots = (spec: StorybookSpec): readonly KnotId[] =>
  spec.knots.filter((k) => k.kind === "start").map((k) => k.id)

/** A caller may omit the active set to use the start knots, never invent a knot or empty the set. */
export const activeKnotProblem = (spec: StorybookSpec | undefined, given: readonly KnotId[]): string | undefined => {
  if (!spec) return "requires a storybook"
  if (!given.length)
    return "is empty, but a storybook always has a knot active: pass the activeKnots the last call returned, or leave it out to start from the start knots"
  const known = spec.knots.map((k) => k.id)
  const unknown = given.filter((id) => !known.includes(id))
  if (unknown.length)
    return `names ${unknown.join(", ")}, not a knot of this storybook: its knots are ${known.join(", ")}`
  if (new Set(given).size !== given.length) return "names a knot twice"
  return undefined
}

/** All `when` conditions on a storybook's knots and diverts, with their lint paths. */
export const storybookConds = (spec?: StorybookSpec): [string, Cond][] =>
  (spec?.knots ?? []).flatMap((k): [string, Cond][] => [
    ...(k.when ? [[`storybook.knots.${k.id}.when`, k.when] as [string, Cond]] : []),
    ...(k.diverts ?? []).flatMap((d, j): [string, Cond][] =>
      d.when ? [[`storybook.knots.${k.id}.diverts[${j}].when`, d.when]] : [],
    ),
  ])

/** Author-written text slots on a storybook's knots and divert cues, with their lint paths. */
export const storybookTexts = (spec?: StorybookSpec): [string, string][] =>
  (spec?.knots ?? []).flatMap((k): [string, string][] => [
    [`storybook.knots.${k.id}.title`, k.title],
    [`storybook.knots.${k.id}.brief`, k.brief],
    ...(k.diverts ?? []).flatMap((d, j): [string, string][] =>
      d.cue !== undefined ? [[`storybook.knots.${k.id}.diverts[${j}].cue`, d.cue]] : [],
    ),
  ])

/** Expands both name holes (`{{user}}`) and state holes (`{{/path}}`, `{{state.x}}`, `{{derived.x}}`, `{{meta.x}}`, `{{lore.x}}`). */
export const expandStorybookText = (text: string, names?: Names, state?: Paths): string => {
  const named = names ? expand(text, names) : text
  return state ? expandState(named, state) : named
}

export interface ActiveKnotView {
  readonly id: KnotId
  readonly title: string
  readonly kind: KnotKind
}

export interface ProjectedStorybookKnot {
  readonly id: KnotId
  readonly title: string
  readonly text: string
  readonly rawText: string
  readonly when?: Cond
}

/** Resolves active knot ids to lightweight `ActiveKnotView` entries for TurnDetail / Inspector. */
export const activeKnotViews = (
  spec: StorybookSpec | undefined,
  ids: readonly KnotId[],
  names?: Names,
  state?: Paths,
): readonly ActiveKnotView[] | undefined => {
  if (!spec) return undefined
  return ids.flatMap((kid) => {
    const k = spec.knots.find((x) => x.id === kid)
    return k ? [{ id: k.id, title: expandStorybookText(k.title, names, state), kind: k.kind }] : []
  })
}

/** Projects active knots whose `when` holds into expanded Zone 4 `<storybook>` entries (0 bytes for unreached knots). */
export const projectedStorybook = (
  spec: StorybookSpec | undefined,
  activeIds: readonly KnotId[],
  state: Paths,
  events: readonly string[],
  names: Names,
): readonly ProjectedStorybookKnot[] =>
  projectedKnots(spec, activeIds, state, events).map((k) => ({
    id: k.id,
    title: expandStorybookText(k.title, names, state),
    text: expandStorybookText(k.brief, names, state),
    rawText: k.brief,
    ...(k.when && { when: k.when }),
  }))

/** Compact read-only summary of a StorybookSpec for UI display. */
export const storybookSummary = (spec: StorybookSpec) => ({
  total: spec.knots.length,
  starts: spec.knots.filter((k) => k.kind === "start").map((k) => k.title || k.id),
  ends: spec.knots.filter((k) => k.kind === "end").length,
})

/** The active knots whose optional `when` gate holds at `(state, events)` — unreached knots are never projected. */
export const projectedKnots = (
  spec: StorybookSpec | undefined,
  activeIds: readonly KnotId[],
  state: Paths,
  events: readonly string[],
): readonly StorybookKnot[] => {
  if (!spec || !activeIds.length) return []
  const byId = new Map(spec.knots.map((k) => [k.id, k]))
  const out: StorybookKnot[] = []
  for (const id of activeIds) {
    const k = byId.get(id)
    if (!k) continue
    if (k.when && !holds(k.when, state, events)) continue
    out.push(k)
  }
  return out
}

export interface PlannedCueProbe {
  readonly id: string
  readonly from: KnotId
  readonly to: KnotId
  readonly label: string
  readonly cue: string
}

/** Splits outgoing diverts of `activeIds` whose deterministic `when` holds into immediate pure targets and semantic cue probes. */
export const planDiverts = (
  spec: StorybookSpec,
  activeIds: readonly KnotId[],
  state: Paths,
  events: readonly string[],
): {
  readonly pureFired: ReadonlyMap<KnotId, readonly KnotId[]>
  readonly cueProbes: readonly PlannedCueProbe[]
} => {
  const byId = new Map(spec.knots.map((k) => [k.id, k]))
  const pureFired = new Map<KnotId, KnotId[]>()
  const cueProbes: PlannedCueProbe[] = []
  for (const id of activeIds) {
    const k = byId.get(id)
    if (!k || k.kind === "end" || !k.diverts?.length) continue
    const pureTargets: KnotId[] = []
    for (const d of k.diverts) {
      if (d.cue !== undefined) continue
      if (d.when && !holds(d.when, state, events)) continue
      if (!byId.has(d.to)) continue
      if (!pureTargets.includes(d.to)) pureTargets.push(d.to)
    }
    if (pureTargets.length) pureFired.set(id, pureTargets)
    const pureSet = new Set(pureTargets)
    k.diverts.forEach((d, idx) => {
      if (d.cue === undefined) return
      if (d.when && !holds(d.when, state, events)) return
      const target = byId.get(d.to)
      if (!target || pureSet.has(d.to)) return
      cueProbes.push({
        id: `${id}:${idx}`,
        from: id,
        to: d.to,
        label: `${k.title || k.id} → ${target.title || target.id}`,
        cue: d.cue,
      })
    })
  }
  return { pureFired, cueProbes }
}

const EMPTY_SET: ReadonlySet<string> = new Set()

/** Repeatedly applies pure `when` diverts (`cue === undefined`) until fixpoint, guarded against cycles: the knots
 *  active then, and every divert that moved one on the way, in order. */
export const settleDiverts = (
  spec: StorybookSpec,
  activeIds: readonly KnotId[],
  state: Paths,
  events: readonly string[],
): {
  readonly active: readonly KnotId[]
  readonly fired: readonly { readonly from: KnotId; readonly to: KnotId }[]
} => {
  const fired: { from: KnotId; to: KnotId }[] = []
  if (!activeIds.length) return { active: activeIds, fired }
  let cur = activeIds
  const seen = new Set<string>([cur.join("\0")])
  const limit = spec.knots.length + 1
  for (let step = 0; step < limit; step++) {
    const { pureFired } = planDiverts(spec, cur, state, events)
    if (!pureFired.size) break
    const next = applyDiverts(cur, pureFired, EMPTY_SET, [])
    const sig = next.join("\0")
    if (seen.has(sig)) break
    seen.add(sig)
    for (const [from, targets] of pureFired) for (const to of targets) fired.push({ from, to })
    cur = next
  }
  return { active: cur, fired }
}

/** The knots active once pure `when` diverts settle (`settleDiverts`). */
export const settlePureDiverts = (
  spec: StorybookSpec,
  activeIds: readonly KnotId[],
  state: Paths,
  events: readonly string[],
): readonly KnotId[] => settleDiverts(spec, activeIds, state, events).active

/** Computes the next active knot ids from fired pure diverts and fired cue probes; any knot with no fired divert stays active. */
/** A condition that reads what no opening holds before code runs or the story is played. */
const unknowable = (c: Cond) => reads(c).some((p) => namespaceOf(p) === "derived" || namespaceOf(p) === "lore")

export const applyDiverts = (
  activeIds: readonly KnotId[],
  pureFired: ReadonlyMap<KnotId, readonly KnotId[]>,
  firedCueIds: ReadonlySet<string>,
  cueProbes: readonly PlannedCueProbe[],
): readonly KnotId[] => {
  const cueByFrom = new Map<KnotId, KnotId[]>()
  for (const p of cueProbes) {
    if (!firedCueIds.has(p.id)) continue
    const list = cueByFrom.get(p.from) ?? []
    if (!list.includes(p.to)) list.push(p.to)
    cueByFrom.set(p.from, list)
  }
  const next: KnotId[] = []
  const pushUnique = (id: KnotId) => {
    if (!next.includes(id)) next.push(id)
  }
  for (const id of activeIds) {
    const targets = [...(pureFired.get(id) ?? []), ...(cueByFrom.get(id) ?? [])]
    if (targets.length) {
      for (const t of targets) pushUnique(t)
    } else {
      pushUnique(id)
    }
  }
  return next
}

/** Where a story's first turn reads its plan: the state and events it opens on (a greeting's, or the card's own). */
export interface Opening {
  readonly where: string
  readonly scope: Paths
  readonly events: readonly string[]
}

/** Where a story's first turn opens: each greeting's state and events, or the card's own state with none. A greeting
 *  whose patches do not apply is another rule's error, and opens nothing here. */
export const firstTurns = (
  greetings: readonly { readonly patches?: readonly JsonPatchOp[]; readonly events?: readonly string[] }[],
  compiled: CompiledState,
): Opening[] => {
  const at = (where: string, patches: readonly JsonPatchOp[], events: readonly string[]): Opening[] => {
    try {
      const state = applyPatch(compiled.initial, patches)
      return [{ where, scope: { state, derived: {}, lore: {}, meta: fieldMeta(compiled, state) }, events }]
    } catch {
      return []
    }
  }
  return greetings.length
    ? greetings.flatMap((g, i) => at(`from greetings[${i}]`, g.patches ?? [], g.events ?? []))
    : at("of a story with no greeting", [], [])
}

/** Knots active together may not declare opposite values for one pipeline stage. Which knots are active together is
 *  decided here only where it is known before any turn. The graph alone: a knot with no pure (cue-less) divert stays
 *  put until a cue fires after a scene, so such start knots are all active when the story opens, and such targets of
 *  one knot's unconditional pure diverts (no `when`, no `cue`) enter together whenever that knot is reached. And each
 *  `opening`, as its first turn settles it (derived.ts `activeKnots` on an empty path): the start knots moved by the
 *  pure diverts its state and events take, a router a start field chooses read on the value it opens with; unless a
 *  pure divert reads what only code or play gives (`derived`, `lore`). Every other co-activity is left to the plan's
 *  runtime check (plan.ts `resolvePlan`), which refuses the turn and names the pair. */
export const checkKnotPipelines = (book: StorybookSpec, openings: readonly Opening[] = []): StorybookDiagnostic[] => {
  const byId = new Map(book.knots.map((k) => [k.id, k]))
  const stays = (k: StorybookKnot | undefined): k is StorybookKnot =>
    k !== undefined && !(k.diverts ?? []).some((d) => d.cue === undefined)
  const together: [string, StorybookKnot[]][] = [
    ["when the story opens", book.knots.filter((k) => k.kind === "start" && stays(k))],
    ...book.knots.map((k): [string, StorybookKnot[]] => [
      `on entering ${k.id}`,
      [...new Set((k.diverts ?? []).filter((d) => d.cue === undefined && !d.when).map((d) => d.to))]
        .map((id) => byId.get(id))
        .filter(stays),
    ]),
    ...(book.knots.some((k) => (k.diverts ?? []).some((d) => d.cue === undefined && d.when && unknowable(d.when)))
      ? []
      : openings.map(({ where, scope, events }): [string, StorybookKnot[]] => {
          const ids = settlePureDiverts(book, startKnots(book), scope, events)
          return [`on the first turn ${where}`, book.knots.filter((k) => ids.includes(k.id))]
        })),
  ]
  const seen = new Set<string>()
  return together.flatMap(([where, knots]) =>
    knots.flatMap((a, i) =>
      knots.slice(i + 1).flatMap((b) =>
        mergeKnotPolicies([a, b]).conflicts.flatMap((c): StorybookDiagnostic[] => {
          const key = `${c.stage}:${c.left}:${c.right}`
          if (seen.has(key)) return []
          seen.add(key)
          return [
            {
              rule: "knot-pipeline-conflict",
              level: "error",
              path: `storybook.knots.${c.left}.pipeline.${c.stage}`,
              message: `${c.left} and ${c.right} disagree on ${c.stage}, and both are active ${where}`,
              hint: "declare the stage on one of them only, or the same value on both",
            },
          ]
        }),
      ),
    ),
  )
}
