// The workshop's reading of a card's state: one entry for each property `state.schema` declares at its top, with the two
// things an author says of it in words (`x-label`, `x-prompt`), those words written back where the schema holds them,
// and all else about it as the source it is. The schema is read as it is written, not compiled, so each word keeps its
// place in it. Pure data: test/state-fields.test.ts.
import { resolveJsonRef } from "@effect-tavern/provider/src/json-schema.ts"
import { withoutLogicOwned } from "@effect-tavern/runtime/src/partial-json-schema.ts"
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { MISSING, resolvePointer, tokensToPointer } from "@effect-tavern/runtime/src/state-meta.ts"
import { word } from "./manuscript.ts"
import { put } from "./pack.ts"

type Node = Readonly<Record<string, unknown>>
type Path = readonly string[]
interface Spot {
  readonly node: Node
  readonly at: Path
}

export type StateKind = "enum" | "boolean" | "number" | "string" | "array" | "map" | "object" | "mixed"

export interface StateField {
  /** Its JSON Pointer in the state; the whole state's is empty. */
  id: string
  /** Its key in the state; none for a state that is one value, a list or a map. */
  path: string
  /** What the player sees it called: its label, else its key. */
  name: string
  label?: string
  prompt?: string
  kind?: StateKind
  min?: number
  max?: number
  /** Where the story starts it, when that is one plain value. */
  initial?: string | number | boolean
  /** card.logic alone writes it: `record` is never offered the field, so guidance for it would reach no one. */
  logic: boolean
  hidden: boolean
  /** The rest of it as JSON: its schema without the two texts, where the story starts it, and every definition its
   *  schema refers to. */
  source: string
  labelAt: Path
  promptAt: Path
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v)
const listed = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const textIn = (node: Node, key: string) => (typeof node[key] === "string" ? node[key] : undefined)

/** The nodes that together declare one place, the one whose words hold first. A `$ref` stands for its definition alone:
 *  the runtime reads no word written beside it. */
const spotsOf = (root: StateSpec["schema"], { node, at }: Spot, seen: readonly string[] = []): Spot[] => {
  const ref = node["$ref"]
  if (typeof ref === "string") {
    const found = seen.includes(ref) ? undefined : resolveJsonRef(root, ref)
    return isNode(found?.target) ? spotsOf(root, { node: found.target, at: found.tokens }, [...seen, ref]) : []
  }
  const members = (key: string) =>
    listed(node[key]).flatMap((sub, i) =>
      isNode(sub) && sub["type"] !== "null" ? spotsOf(root, { node: sub, at: [...at, key, String(i)] }, seen) : [],
    )
  return [...members("allOf"), { node, at }, ...members("anyOf"), ...members("oneOf")]
}

const KINDS: Readonly<Record<string, StateKind>> = {
  boolean: "boolean",
  integer: "number",
  number: "number",
  string: "string",
  array: "array",
}
const kindOf = ({ node }: Spot): StateKind[] => {
  if (Array.isArray(node["enum"]) || "const" in node) return ["enum"]
  const types = [node["type"]].flat().filter((type) => typeof type === "string" && type !== "null")
  if (!types.length) return node["properties"] ? ["object"] : node["items"] ? ["array"] : []
  return types.map((type) => KINDS[type as string] ?? (node["properties"] ? "object" : "map"))
}

const shapeOf = (spots: readonly Spot[]): Pick<StateField, "kind" | "min" | "max"> => {
  const kinds = new Set(spots.flatMap(kindOf))
  const kind = kinds.size > 1 ? "mixed" : [...kinds][0]
  const bound = (key: string) => spots.map(({ node }) => node[key]).find((v) => typeof v === "number")
  const [min, max] = kind === "number" ? [bound("minimum"), bound("maximum")] : []
  return { ...(kind && { kind }), ...(min !== undefined && { min }), ...(max !== undefined && { max }) }
}

const DEFS = ["$defs", "definitions"] as const

/** Every definition `value` refers to, and those they refer to in turn, under the keys their references name. */
const definitionsOf = (root: StateSpec["schema"], value: unknown): Record<string, Record<string, unknown>> => {
  const out: Record<string, Record<string, unknown>> = {}
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return
    const ref = isNode(v) ? v["$ref"] : undefined
    const [group, name] = (typeof ref === "string" && resolveJsonRef(root, ref)?.tokens) || []
    if (group !== undefined && name !== undefined && DEFS.some((key) => key === group) && !out[group]?.[name]) {
      const found = (root[group] as Record<string, unknown>)[name]
      out[group] = { ...out[group], [name]: found }
      walk(found)
    }
    Object.values(v).forEach(walk)
  }
  walk(value)
  return out
}

/** The state's entries, in the schema's order: its top properties, else the state whole. What an entry holds, however
 *  deep, is its source. */
export const stateFields = (state: StateSpec | undefined): StateField[] => {
  if (!state) return []
  const root = state.schema
  const declaring = spotsOf(root, { node: root, at: [] }).filter(({ node }) => isNode(node["properties"]))
  const entries = new Map<string, Spot>()
  for (const { node, at } of declaring)
    for (const [key, sub] of Object.entries(node["properties"] as Node))
      if (isNode(sub) && !entries.has(key)) entries.set(key, { node: sub, at: [...at, "properties", key] })
  if (!declaring.length) entries.set("", { node: root, at: [] })
  const recorded = withoutLogicOwned({
    ...root,
    properties: Object.fromEntries([...entries].map(([key, { node }]) => [key, node])),
  })["properties"] as Node
  const sealed = declaring.some(({ node }) => node["x-authority"] === "logic") // the state whole is card.logic's

  return [...entries].flatMap(([key, from]): StateField[] => {
    const spots = spotsOf(root, from)
    if (!spots.length) return []
    const said = (word: string) => {
      const spot = spots.find(({ node }) => textIn(node, word) !== undefined)
      return { text: spot && textIn(spot.node, word), at: (spot ?? spots[0]).at }
    }
    const [label, prompt] = [said("x-label"), said("x-prompt")]
    const tokens = declaring.length ? [key] : []
    const initial = resolvePointer(state.initial, tokens)
    const bare = written(written(root, label.at, "x-label", undefined), prompt.at, "x-prompt", undefined)
    const own = Object.entries(resolvePointer(bare, from.at) as Node)
    // a whole state's schema holds the definitions too: only those it refers to are drawn, as for any other entry
    const schema = Object.fromEntries(from.at.length ? own : own.filter(([k]) => !DEFS.some((defs) => defs === k)))
    return [
      {
        id: tokensToPointer(tokens),
        path: key,
        name: label.text?.trim() || said("title").text?.trim() || key,
        ...(label.text !== undefined && { label: label.text }),
        ...(prompt.text !== undefined && { prompt: prompt.text }),
        ...shapeOf(spots),
        ...((typeof initial === "string" || typeof initial === "number" || typeof initial === "boolean") && {
          initial,
        }),
        logic: sealed || !Object.hasOwn(recorded, key),
        hidden: spots.some(({ node }) => node["x-hidden"] === true),
        source: JSON.stringify(
          { ...(key && { key }), schema, ...(initial !== MISSING && { initial }), ...definitionsOf(bare, schema) },
          null,
          2,
        ),
        labelAt: label.at,
        promptAt: prompt.at,
      },
    ]
  })
}

/** Whether guidance written for the field reaches `record`, or is there already to be read. */
export const takesPrompt = (field: StateField): boolean => !field.logic || field.prompt !== undefined

/** `node` with `key` set at the place `at` names, every other key where it was; the same node when nothing changes. */
const written = <T extends object>(node: T, at: Path, key: string, value: string | undefined): T => {
  const [head, ...rest] = at
  const own = node as Record<string, unknown>
  if (head === undefined) return own[key] === value ? node : (put(own, key, value) as T)
  const child = own[head] as object
  const next = written(child, rest, key, value)
  if (next === child) return node
  return (Array.isArray(node) ? node.with(Number(head), next) : { ...node, [head]: next }) as T
}

/** The state with a field's two texts as the author left them; the state itself when they left them as they were. */
export const wordedState = (
  state: StateSpec,
  field: StateField,
  now: { readonly label: string; readonly prompt: string },
): StateSpec => {
  const defaultName = field.label ?? field.name
  const trimmedLabel = now.label.trim()
  const nextLabel =
    now.label === defaultName ? field.label : !trimmedLabel || trimmedLabel === field.path ? undefined : trimmedLabel
  const labelled = written(state.schema, field.labelAt, "x-label", nextLabel)
  const schema = written(labelled, field.promptAt, "x-prompt", word(now.prompt, field.prompt))
  return schema === state.schema ? state : { ...state, schema }
}
