import { Schema } from "effect"
import { Cond } from "../cond.ts"
import type { Theater } from "../theater.ts"

// Card validation needs the ProductId brand, but importing its schema here would pull the runtime ID module into the
// browser bundle. Keep this wire-level spelling aligned with ids.ts's storedId contract.
const ProductIdSchema = Schema.String.check(Schema.isMinLength(1), Schema.isTrimmed()).pipe(Schema.brand("ProductId"))

/** Where a view mounts. `inline`: a box in the reading flow. `dock`: a panel beside it. `stream`: the reading flow
 *  itself, one document in its place that stays mounted across turns while the host keeps its top bar, composer and
 *  docks. `stage`: the whole reader. */
export const ViewSurface = Schema.Literals(["inline", "dock", "stream", "stage"])
export type ViewSurface = typeof ViewSurface.Type

export const ViewResidency = Schema.Literals(["latest", "past", "turn"])
export type ViewResidency = typeof ViewResidency.Type

export const DockSlot = Schema.Literals(["side", "top", "bottom"])
export type DockSlot = typeof DockSlot.Type

/** What the host keeps around a stage while it owns the reader. `default`: its own top bar and side rail.
 *  `minimal`: a small floating capsule alone (the run in flight and its stop, the inspector, the way back to the
 *  native reader). */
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
  /** A stage's alone (`StageChrome`). */
  chrome: Schema.optionalKey(StageChrome),
  /** Whether a dock, stream or stage mounts on an empty story (no turn yet), reading the card's starting state with
   *  `turn: null`. Unsaid, a stage of a card with no greetings does and nothing else does (`mountsOnEmpty`). */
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
 *  each sharing its slot by `weight`; a stream fills the reading flow's place and a stage the reader, as the host
 *  gives them. */
export type ResolvedFrame =
  | { readonly surface: "inline"; readonly height: number }
  | { readonly surface: "inline"; readonly aspect: number }
  | { readonly surface: "dock"; readonly dock: "side"; readonly width: number; readonly weight: number }
  | { readonly surface: "dock"; readonly dock: "top" | "bottom"; readonly height: number; readonly weight: number }
  | { readonly surface: "stream" }
  | { readonly surface: "stage" }

/** The box of a view that declares none of its extent. */
export const FRAME_DEFAULTS = { inlineHeight: 240, sideWidth: 340, bandHeight: 180, weight: 1 } as const

/** The one resolution of a view's declared frame. Fields its surface does not read (lint names them) are not read. */
export const resolveFrame = (v: Pick<ViewSpec, "surface" | "dock" | "frame">): ResolvedFrame => {
  const surface = effectiveSurface(v)
  const f = v.frame ?? {}
  if (surface === "stage" || surface === "stream") return { surface }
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
  if (surface === "stage" || surface === "stream") return []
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

/** Why a view does not mount: its `when` does not hold; its turn has none of what it consumes; a latest view off the
 *  head, a past one on it; a stage owns the reader; a stream draws the reading flow an inline view lives in; on an empty
 *  story, it is not one that mounts there (`mountsOnEmpty`). */
export type MountReason =
  | "guard-false"
  | "turn-nothing"
  | "latest-not-head"
  | "past-is-head"
  | "stage-takeover"
  | "stream-takeover"
  | "not-on-empty"

export const viewApplies = (
  view: Pick<ViewSpec, "id" | "when">,
  node: { applicableViews?: readonly string[] },
): boolean => !view.when || !!node.applicableViews?.includes(view.id)

/**
 * Single mount predicate shared across runtime, client, and CLI.
 * Returns `undefined` when the view should mount at `at`, or the reason it does not.
 */
export const viewMount = (
  view: Pick<ViewSpec, "surface" | "residency" | "consumes">,
  at: { applies: boolean; head: boolean; theater: Readonly<Record<string, unknown>> },
): MountReason | undefined => {
  if (!at.applies) return "guard-false"
  const res = effectiveResidency(view)
  if (res === "latest") return at.head ? undefined : "latest-not-head"
  if (res === "past" && at.head) return "past-is-head"
  return !view.consumes?.length || view.consumes.some((id) => at.theater[id] !== undefined) ? undefined : "turn-nothing"
}

/** Whether a view mounts on an empty story: never an inline one (it lives in a turn, and there is none); a dock, a
 *  stream or a stage as it declares, and unsaid a stage alone, where the card has no greeting to open with. Its `when`
 *  is judged on the card's starting state like any turn's. */
export const mountsOnEmpty = (
  view: Pick<ViewSpec, "surface" | "mountOnEmpty">,
  card: { readonly greetings: number },
): boolean => {
  const surface = effectiveSurface(view)
  if (surface === "inline") return false
  return view.mountOnEmpty ?? (surface === "stage" && card.greetings === 0)
}
