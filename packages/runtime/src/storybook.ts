// External Storybook topology contract (Ink Knot & Divert / Storylet skeleton, #343).
// Authored externally (.storybook.yaml / .storybook.json), statically validated on import and by `tavern card check`.
import { Schema } from "effect"
import { Cond } from "./cond.ts"

export const KnotId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_\-\u4e00-\u9fff]{1,64}$/u))
export type KnotId = typeof KnotId.Type

export const KnotKind = Schema.Literals(["start", "beat", "end"])
export type KnotKind = typeof KnotKind.Type

export const Divert = Schema.Struct({
  to: KnotId,
  /** Deterministic gate over card.state, events, and card.logic.derive (/derived/*); 0 LLM cost. */
  when: Schema.optionalKey(Cond),
  /** Semantic transition criterion evaluated post-turn (looking backward at the completed <scene>). */
  cue: Schema.optionalKey(Schema.String),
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
})
export type StorybookKnot = typeof StorybookKnot.Type

export const StorybookSpec = Schema.Struct({
  knots: Schema.Array(StorybookKnot),
})
export type StorybookSpec = typeof StorybookSpec.Type

export const decodeStorybook = Schema.decodeUnknownSync(StorybookSpec)

export interface StorybookDiagnostic {
  readonly rule: "storybook-graph"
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
    ;(k.diverts ?? []).forEach((d, j) => {
      if (d.cue !== undefined && !d.cue.trim()) {
        err(`storybook.knots.${k.id}.diverts[${j}].cue`, `divert cue on "${k.id}" is empty`)
      }
    })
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
    ;(k.diverts ?? []).forEach((d, j) => {
      if (!byId.has(d.to)) {
        err(`storybook.knots.${k.id}.diverts[${j}].to`, `divert target "${d.to}" does not exist`)
        return
      }
      adj.get(k.id)!.push(d.to)
      rev.get(d.to)!.push(k.id)
    })
  }

  // Forward reachability from all start knots
  if (starts.length) {
    const reachable = new Set<string>(starts)
    const queue = [...starts]
    while (queue.length) {
      const cur = queue.shift()!
      for (const next of adj.get(cur) ?? []) {
        if (!reachable.has(next)) {
          reachable.add(next)
          queue.push(next)
        }
      }
    }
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
    const canEnd = new Set<string>(ends)
    const queue = [...ends]
    while (queue.length) {
      const cur = queue.shift()!
      for (const prev of rev.get(cur) ?? []) {
        if (!canEnd.has(prev)) {
          canEnd.add(prev)
          queue.push(prev)
        }
      }
    }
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

/** All `when` conditions on a storybook's knots and diverts, with their lint paths. */
export const storybookConds = (spec?: StorybookSpec): [string, Cond][] =>
  (spec?.knots ?? []).flatMap((k): [string, Cond][] => [
    ...(k.when ? [[`storybook.knots.${k.id}.when`, k.when] as [string, Cond]] : []),
    ...(k.diverts ?? []).flatMap((d, j): [string, Cond][] =>
      d.when ? [[`storybook.knots.${k.id}.diverts[${j}].when`, d.when]] : [],
    ),
  ])

/** Author-written text slots on a storybook's knots, with their lint paths. */
export const storybookTexts = (spec?: StorybookSpec): [string, string][] =>
  (spec?.knots ?? []).flatMap((k): [string, string][] => [
    [`storybook.knots.${k.id}.title`, k.title],
    [`storybook.knots.${k.id}.brief`, k.brief],
  ])

/** Compact read-only summary of a StorybookSpec for UI display. */
export const storybookSummary = (spec: StorybookSpec) => ({
  total: spec.knots.length,
  starts: spec.knots.filter((k) => k.kind === "start").map((k) => k.title || k.id),
  ends: spec.knots.filter((k) => k.kind === "end").length,
})
