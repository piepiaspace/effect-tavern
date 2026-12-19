import { effectiveDock, effectiveSurface, frameFields, type ViewFrame, type ViewSpec } from "./schema.ts"

export interface PlacementFault {
  readonly message: string
  /** Where in the view, as a path suffix (`.frame.width`). */
  readonly at: string
  readonly hint: string
  readonly level: "error" | "warn"
}

/** What a view declares about its place that its surface does not read: each field of a ViewSpec belongs to some
 *  surfaces, and one declared elsewhere is the author's mistake, named here once for every host (lint.ts). */
export const placementFaults = (
  view: Pick<ViewSpec, "surface" | "dock" | "frame" | "residency" | "chrome" | "mountOnEmpty">,
): readonly PlacementFault[] => {
  const out: PlacementFault[] = []
  const bad = (message: string, at: string, hint: string, level: PlacementFault["level"] = "error") =>
    out.push({ message, at, hint, level })
  const surface = effectiveSurface(view)
  if (surface !== "inline" && view.residency !== undefined && view.residency !== "latest")
    bad(
      `surface "${surface}" always mounts as latest; residency "${view.residency}" is ignored`,
      ".residency",
      'remove residency or set residency: "latest"',
      "warn",
    )
  if (view.frame) {
    const where = surface === "dock" ? `a ${effectiveDock(view)} dock` : `surface "${surface}"`
    const reads = frameFields(view)
    if (!reads.length) bad(`${where} fills what the host gives it; it has no frame`, ".frame", "remove frame")
    else
      for (const key of Object.keys(view.frame) as (keyof ViewFrame)[])
        if (!reads.includes(key))
          bad(
            `${where} has no frame ${key}; its frame is ${reads.join(" and ")}`,
            `.frame.${key}`,
            `remove frame.${key}`,
          )
    if (surface === "inline" && view.frame.height !== undefined && view.frame.aspect !== undefined)
      bad(
        "an inline frame is a height or an aspect, never both",
        ".frame",
        "keep height for a fixed box, or aspect for one that follows the column's width",
      )
  }
  if (view.dock !== undefined && surface !== "dock")
    bad(`surface "${surface}" has no dock slot`, ".dock", 'remove dock, or set surface: "dock"')
  if (view.chrome !== undefined && surface !== "stage")
    bad(
      `chrome is a stage's: surface "${surface}" keeps the host's own`,
      ".chrome",
      'remove chrome, or set surface: "stage"',
    )
  if (view.mountOnEmpty !== undefined && surface === "inline")
    bad(
      "an inline view lives in a turn; an empty story has none to mount it on",
      ".mountOnEmpty",
      "remove mountOnEmpty, or make the view a dock, a stream or a stage",
    )
  return out
}
