import type { CardPersona, Effect_, Field, LoreEntry, Readout } from "./card.ts"
import type { Cond } from "./cond.ts"

// the ints a comparison on `path` splits an axis at: `gte v` / `lt v` turn at v, `gt v` / `lte v` at v + 1
const cutsOf = (c: Cond | undefined, path: string): number[] =>
  !c
    ? []
    : "all" in c
      ? c.all.flatMap((x) => cutsOf(x, path))
      : "any" in c
        ? c.any.flatMap((x) => cutsOf(x, path))
        : "not" in c
          ? cutsOf(c.not, path)
          : "op" in c && c.path.replace(/^fields\./, "") === path
            ? [c.op === "gt" || c.op === "lte" ? c.value + 1 : c.value]
            : []

/** The stage thresholds of a meter on `path`: every comparison in `whens` (the fiction bands' conditions) plus 0 when
 *  the scale crosses it, strictly inside (min, max), sorted and deduplicated. */
export const cuts = (path: string, min: number, max: number, whens: readonly (Cond | undefined)[] = []): number[] =>
  [...new Set([0, ...whens.flatMap((w) => cutsOf(w, path))].filter((x) => x > min && x < max))].sort((a, b) => a - b)

/** What a client draws a field as: an enum a step track; an int with both bounds a
 *  meter, either a gauge (a stock filled from min, `now / max`) or a scale (a point on an axis in stages, equal cells
 *  with a dot); anything else a value row. The meter is what `view` says, else a scale when the reach crosses below
 *  zero or the bands cut two or more stages, else a gauge. `cuts` are the stage thresholds, from the bands' `when`. */
export type Drawn = { as: "steps" } | { as: "gauge" | "scale"; cuts: number[] } | { as: "value" }

export const drawn = (f: Field, whens: readonly (Cond | undefined)[] = []): Drawn => {
  if (f.type === "enum" && f.options) return { as: "steps" }
  if (f.type !== "int" || f.min === undefined || f.max === undefined) return { as: "value" }
  const c = [...new Set([...cuts(f.path, f.min, f.max, whens), ...(f.bands ?? []).slice(1).map((b) => b.min)])].sort(
    (a, b) => a - b,
  )
  return { as: f.view ?? (f.min < 0 || c.length >= 2 ? "scale" : "gauge"), cuts: c }
}

export const loreLayers = (e: LoreEntry): readonly string[] => e.layers ?? [e.text!]

export const unlocked: Cond = { all: [] }

export const closed: Cond = { any: [] }

/** A single body whose visibility and depth cannot change with the story. */
export const staticLore = (e: LoreEntry): boolean => {
  const unlock = e.unlock ?? unlocked
  const offer = e.offer ?? closed
  const gates = Array.isArray(unlock) ? unlock : [unlock]
  return (
    loreLayers(e).length === 1 &&
    gates.length === 1 &&
    "all" in gates[0] &&
    !gates[0].all.length &&
    (("any" in offer && !offer.any.length) || ("all" in offer && !offer.all.length))
  )
}

export const personaLabel = (p?: CardPersona): string =>
  p?.name?.trim() || (p?.text?.trim() ?? "").split(/(?<=[。！？!?])\s*|(?<=\.)(?:\s+|$)/)[0]

/** A readout as its answers: each answer's id (what the node stores), its text (what the model reads beside it), its
 *  effects and its place under `rules.readouts.<id>`. Every reader of a readout's answers goes through here. */
export const readoutOptions = (q: Readout): { id: string; text: string; do: readonly Effect_[]; at: string }[] => {
  if (q.kind === "boolean")
    return [
      { id: "true", text: "yes", do: q.yes ?? [], at: "yes" },
      { id: "false", text: "no", do: q.no ?? [], at: "no" },
    ]
  if (q.kind === "score") {
    const into = q.into
    return q.levels.map((text, i) => {
      const v = (into?.offset ?? 0) + i * (into?.step ?? 1)
      return {
        id: String(i),
        text,
        do: into ? [into.mode === "set" ? { path: into.path, set: v } : { path: into.path, add: v }] : [],
        at: "into",
      }
    })
  }
  return q.options.map((o) => ({ ...o, at: `options.${o.id}.do` }))
}
/** The author's text of a readout, by its place: the question, then its options or levels. */
export const readoutTexts = (q: Readout): [string, string][] => [
  [`rules.readouts.${q.id}.text`, q.text],
  ...(q.kind === "boolean"
    ? []
    : q.kind === "score"
      ? q.levels.map((t, i): [string, string] => [`rules.readouts.${q.id}.levels[${i}]`, t])
      : q.options.map((o): [string, string] => [`rules.readouts.${q.id}.options.${o.id}.text`, o.text])),
]
