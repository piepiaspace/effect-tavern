import { Schema } from "effect"
import { Cond } from "../cond.ts"
import { ProductId } from "../ids.ts"
import type { Theater } from "../theater.ts"

export const ViewSurface = Schema.Literals(["inline", "dock", "stage"])
export type ViewSurface = typeof ViewSurface.Type

export const ViewResidency = Schema.Literals(["latest", "past", "turn"])
export type ViewResidency = typeof ViewResidency.Type

export const DockSlot = Schema.Literals(["side", "top", "bottom"])
export type DockSlot = typeof DockSlot.Type

export const ViewSpec = Schema.Struct({
  id: ProductId,
  label: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(ViewSurface),
  dock: Schema.optionalKey(DockSlot),
  /** A dock's share of its slot beside the other docks there (flex grow, 1 by default); each keeps its own scroll. */
  weight: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
  residency: Schema.optionalKey(ViewResidency),
  when: Schema.optionalKey(Cond),
  consumes: Schema.optionalKey(Schema.Array(ProductId)),
  html: Schema.String,
  css: Schema.optionalKey(Schema.String),
  script: Schema.optionalKey(Schema.String),
})
export type ViewSpec = typeof ViewSpec.Type

export const effectiveSurface = (v: Pick<ViewSpec, "surface">): ViewSurface => v.surface ?? "inline"

export const effectiveDock = (v: Pick<ViewSpec, "dock">): DockSlot => v.dock ?? "side"

export const effectiveWeight = (v: Pick<ViewSpec, "weight">): number => v.weight ?? 1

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
  view: Pick<ViewSpec, "surface" | "residency" | "consumes">,
  at: { applies: boolean; head: boolean; theater: Readonly<Record<string, unknown>> },
): MountReason | undefined => {
  if (!at.applies) return "guard-false"
  const res = effectiveResidency(view)
  if (res === "latest") return at.head ? undefined : "latest-not-head"
  if (res === "past" && at.head) return "past-is-head"
  return !view.consumes?.length || view.consumes.some((id) => at.theater[id] !== undefined) ? undefined : "turn-nothing"
}
