// The inspector's chain: one turn's calls as lines, each under the track it ran on.
import type { LoopStep } from "@effect-tavern/provider/src/tool-events.ts"
import { directRole } from "./inspect-direct.ts"
import { nativeTrace, ordinals, reasoning, type Row, said } from "./inspect.ts"

/** What a line stands for, and the detail draws. */
export type Subject =
  | { kind: "input" }
  | { kind: "untold" }
  | { kind: "notes" }
  | { kind: "chronicle" }
  | { kind: "record"; rows: Row[]; landed: boolean } // landed: its detail is what the node keeps
  | { kind: "track"; track: Track; rows: Row[] }
  | { kind: "call"; row: Row; ord?: number; role?: string } // role: a direct call's job (inspect-direct.ts)
  | { kind: "step"; row: Row; step: LoopStep }
/** What runs beside the settlement: theaters by the phase they were written in, and the off-stage jobs. */
export type Track = "scene" | "postState" | "offstage"
/** The track a call after the prose ran on, by the phase its product was asked for in; one filed before calls said so
 *  ran with the settlement. */
const laneOf = ({ call: c }: Row): "scene" | "record" | "postState" =>
  (c.product && c.asks?.findLast((p) => p.id === c.product)?.inputPhase) || "record"
export interface Line {
  id: string // stable as calls are filed: their place in the trace
  of: Subject
  kids?: Line[]
}
/** The turn's lines in order. `landed`: the node keeps something; `untold`: hooks are left. */
export const chain = (
  rs: readonly Row[],
  has: { landed: boolean; untold: boolean; notes?: boolean; chronicle?: boolean },
): Line[] => {
  const ords = ordinals(rs)
  const call = (row: Row): Line => {
    const i = rs.indexOf(row)
    const id = `call:${i}`
    const steps = nativeTrace(row.call.out)?.steps.filter((s) => s.calls.length || reasoning(s) || said(s)) ?? []
    const role = directRole(row)
    return {
      id,
      of: {
        kind: "call",
        row,
        ...(ords[i] !== undefined && { ord: ords[i] }),
        ...(role !== undefined && { role }),
      },
      ...(steps.length && {
        kids: steps.map((step): Line => ({ id: `${id}:${step.index}`, of: { kind: "step", row, step } })),
      }),
    }
  }
  const out: Line[] = [{ id: "input", of: { kind: "input" } }]
  const group = (lane: Track | "record", of: readonly Row[]): Line => {
    const ran = [...of].sort(
      (a, b) => Number(!!a.call.product) - Number(!!b.call.product) || (a.call.at ?? 0) - (b.call.at ?? 0),
    )
    return {
      id: `${lane}:${rs.indexOf(of[0])}`,
      of: lane === "record" ? { kind: "record", rows: ran, landed: false } : { kind: "track", track: lane, rows: ran },
      kids: ran.map(call),
    }
  }
  let after: Row[] = []
  const settle = () => {
    for (const lane of ["scene", "record", "postState"] as const) {
      const ran = after.filter((row) => laneOf(row) === lane)
      if (ran.length) out.push(group(lane, ran))
    }
    after = []
  }
  const offstage: Row[] = []
  for (const row of rs) {
    if (directRole(row) !== undefined) offstage.push(row)
    else if (row.phase === "record") after.push(row)
    else {
      settle()
      out.push(call(row))
    }
  }
  settle()
  const end = out.findLast((line) => line.of.kind === "record")?.of
  if (end?.kind === "record") end.landed = true
  else if (has.landed) {
    const last = out.at(-1)!.of
    const at = last.kind === "track" && last.track === "postState" ? out.length - 1 : out.length
    out.splice(at, 0, { id: "record", of: { kind: "record", rows: [], landed: true } })
  }
  if (offstage.length) out.push(group("offstage", offstage))
  for (const kind of ["untold", "notes", "chronicle"] as const) if (has[kind]) out.push({ id: kind, of: { kind } })
  return out
}
/** Every line, parents before their children. */
export const flat = (lines: readonly Line[]): Line[] => lines.flatMap((l) => [l, ...flat(l.kids ?? [])])
/** The line a turn opens on: what it recorded, else its last prose, else the player's input. */
export const landing = (lines: readonly Line[]): string =>
  (
    lines.findLast((l) => l.of.kind === "record") ??
    flat(lines).findLast((l) => l.of.kind === "call" && l.of.row.phase === "narrate")
  )?.id ?? "input"
/** The branches open at first: all but lookup's steps. */
export const unfolded = (lines: readonly Line[]): string[] =>
  lines.flatMap((l) =>
    !l.kids || (l.of.kind === "call" && l.of.row.phase === "lookup") ? [] : [l.id, ...unfolded(l.kids)],
  )
/** The branches over a line, outermost first. */
export const above = (lines: readonly Line[], id: string): string[] => {
  for (const l of lines) {
    if (l.kids?.some((k) => k.id === id)) return [l.id]
    const under = l.kids ? above(l.kids, id) : []
    if (under.length) return [l.id, ...under]
  }
  return []
}
