import { Schema } from "effect"
import { Cond } from "../cond.ts"
import type { Theater } from "../theater.ts"

// Card validation needs the ProductId brand, but importing its schema here would pull the runtime ID module into the
// browser bundle. Keep this wire-level spelling aligned with ids.ts's storedId contract.
const ProductIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()).pipe(Schema.brand("ProductId"))

export const ViewSurface = Schema.Literals(["inline", "dock", "stage"])
export type ViewSurface = typeof ViewSurface.Type

export const ViewResidency = Schema.Literals(["latest", "past", "turn"])
export type ViewResidency = typeof ViewResidency.Type

export const DockSlot = Schema.Literals(["side", "top", "bottom"])
export type DockSlot = typeof DockSlot.Type

/** A single inline view may own the complete reading stream while the host keeps its composer and docks. */
export const ViewReplaces = Schema.Literal("stream")
export type ViewReplaces = typeof ViewReplaces.Type

/** The shell chrome used while a stage view owns the reader. */
export const StageChrome = Schema.Literals(["default", "minimal"])
export type StageChrome = typeof StageChrome.Type

const FramePx = Schema.Finite.check(Schema.isGreaterThan(0))
const ASPECT = /^\s*(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)\s*$/
const aspectRatio = (aspect: number | string): number => {
  if (typeof aspect === "number") return aspect
  const parts = ASPECT.exec(aspect)
  return parts ? Number(parts[1]) / Number(parts[2]) : Number.NaN
}
/** Width over height: a positive number, or `W / H` of two positive numbers (card media's `aspect` notation). */
const FrameAspect = Schema.Union([
  FramePx,
  Schema.String.check(
    Schema.makeFilter((s: string) => {
      const ratio = aspectRatio(s)
      return (Number.isFinite(ratio) && ratio > 0) || "aspect is W / H, two positive numbers"
    }),
  ),
])

/** A view's outer box, declared by its author: the host never asks the guest for a size. Which field means what depends
 *  on where the view mounts (`resolveFrame`); one declared where it means nothing is a lint error. */
export const ViewFrame = Schema.Struct({
  /** CSS px: an inline box's height, or a top / bottom dock's band. */
  height: Schema.optionalKey(FramePx),
  /** CSS px: a side dock's column. */
  width: Schema.optionalKey(FramePx),
  /** Width over height (`16 / 9`, or a number): an inline box's height follows the reader column's width. */
  aspect: Schema.optionalKey(FrameAspect),
  /** A dock's share of its slot beside the other docks there (flex grow, 1 when unsaid); each scrolls its own document. */
  weight: Schema.optionalKey(FramePx),
})
export type ViewFrame = typeof ViewFrame.Type

/** How much of the line a view reads (`FrontendSnapshot.history`): its last `n` turns, or all of it, in its first
 *  snapshot; after that it is kept by `history:delta` and may reach further back with `tavern.earlier`. */
export const ViewHistory = Schema.Union([Schema.Int.check(Schema.isGreaterThan(0)), Schema.Literal("all")])
export type ViewHistory = typeof ViewHistory.Type

export const ViewSpec = Schema.Struct({
  id: ProductIdSchema,
  label: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(ViewSurface),
  dock: Schema.optionalKey(DockSlot),
  frame: Schema.optionalKey(ViewFrame),
  residency: Schema.optionalKey(ViewResidency),
  replaces: Schema.optionalKey(ViewReplaces),
  chrome: Schema.optionalKey(StageChrome),
  /** Mount a consuming view before its theater has produced a value, so it can render controls from previewAct. */
  mountOnEmpty: Schema.optionalKey(Schema.Boolean),
  history: Schema.optionalKey(ViewHistory),
  when: Schema.optionalKey(Cond),
  consumes: Schema.optionalKey(Schema.Array(ProductIdSchema)),
  html: Schema.String,
  css: Schema.optionalKey(Schema.String),
  script: Schema.optionalKey(Schema.String),
})
export type ViewSpec = typeof ViewSpec.Type

export const effectiveSurface = (v: Pick<ViewSpec, "surface">): ViewSurface => v.surface ?? "inline"

export const effectiveDock = (v: Pick<ViewSpec, "dock">): DockSlot => v.dock ?? "side"

export const effectiveChrome = (v: Pick<ViewSpec, "chrome">): StageChrome => v.chrome ?? "default"

/** The box a view mounts in, wherever it mounts (client, CLI, any SDK host): an inline box spans the reader column and
 *  is `height` tall, or `aspect` of that width; a side dock is a `width` column, a top or bottom dock a `height` band,
 *  each sharing its slot by `weight`; a stage fills what the host gives it. */
export type ResolvedFrame =
  | { readonly surface: "inline"; readonly height: number }
  | { readonly surface: "inline"; readonly aspect: number }
  | { readonly surface: "dock"; readonly dock: "side"; readonly width: number; readonly weight: number }
  | { readonly surface: "dock"; readonly dock: "top" | "bottom"; readonly height: number; readonly weight: number }
  | { readonly surface: "stage" }

/** The box of a view that declares none of its extent. */
export const FRAME_DEFAULTS = { inlineHeight: 240, sideWidth: 340, bandHeight: 180, weight: 1 } as const

/** The one resolution of a view's declared frame. Fields its surface does not read (lint names them) are not read. */
export const resolveFrame = (v: Pick<ViewSpec, "surface" | "dock" | "frame">): ResolvedFrame => {
  const surface = effectiveSurface(v)
  const f = v.frame ?? {}
  if (surface === "stage") return { surface }
  if (surface === "inline") {
    return f.height === undefined && f.aspect !== undefined
      ? { surface, aspect: aspectRatio(f.aspect) }
      : { surface, height: f.height ?? FRAME_DEFAULTS.inlineHeight }
  }
  const weight = f.weight ?? FRAME_DEFAULTS.weight
  const dock = effectiveDock(v)
  return dock === "side"
    ? { surface, dock, width: f.width ?? FRAME_DEFAULTS.sideWidth, weight }
    : { surface, dock, height: f.height ?? FRAME_DEFAULTS.bandHeight, weight }
}

/** The fields of `frame` a view's surface (and dock slot) reads. */
export const frameFields = (v: Pick<ViewSpec, "surface" | "dock">): readonly (keyof ViewFrame)[] => {
  const surface = effectiveSurface(v)
  if (surface === "stage") return []
  if (surface === "inline") return ["height", "aspect"]
  return effectiveDock(v) === "side" ? ["width", "weight"] : ["height", "weight"]
}

export const effectiveResidency = (v: Pick<ViewSpec, "surface" | "residency" | "consumes">): ViewResidency =>
  effectiveSurface(v) !== "inline" ? "latest" : (v.residency ?? (v.consumes?.length ? "turn" : "latest"))

/** Whether two residency windows can mount simultaneously on the same turn. */
export const residencyOverlaps = (a: ViewResidency, b: ViewResidency): boolean =>
  !((a === "latest" && b === "past") || (a === "past" && b === "latest"))

export function consumableSurface(
  theater: Pick<Theater, "id"> | undefined,
  illustrations?: readonly { theater: string }[],
): boolean {
  return !!theater && !illustrations?.some((i) => i.theater === theater.id)
}

export type MountReason = "guard-false" | "turn-nothing" | "latest-not-head" | "past-is-head" | "stage-takeover"

export const viewApplies = (
  view: Pick<ViewSpec, "id" | "when">,
  node: { applicableViews?: readonly string[] },
): boolean => !view.when || !!node.applicableViews?.includes(view.id)

/**
 * Single mount predicate shared across runtime, client, and CLI.
 * Returns `undefined` when the view should mount at `at`, or the reason it does not.
 */
export const viewMount = (
  view: Pick<ViewSpec, "surface" | "residency" | "consumes" | "mountOnEmpty">,
  at: { applies: boolean; head: boolean; theater: Readonly<Record<string, unknown>> },
): MountReason | undefined => {
  if (!at.applies) return "guard-false"
  const res = effectiveResidency(view)
  if (res === "latest") return at.head ? undefined : "latest-not-head"
  if (res === "past" && at.head) return "past-is-head"
  return !view.consumes?.length || view.mountOnEmpty || view.consumes.some((id) => at.theater[id] !== undefined)
    ? undefined
    : "turn-nothing"
}
