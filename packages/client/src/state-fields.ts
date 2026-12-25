// The workshop's reading of a card's state: every field `state.schema` declares, with the two things an author says of
// one in words (`x-label`, `x-prompt`), and those words written back where the schema holds them. The schema is read as
// it is written, not compiled, so each word keeps its place in it. Pure data: test/state-fields.test.ts.
import { resolveJsonRef } from "@effect-tavern/runtime/src/partial-json-schema.ts"
import type { StateSpec } from "@effect-tavern/runtime/src/state.ts"
import { getAtPointer, tokensToPointer } from "@effect-tavern/runtime/src/state-meta.ts"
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
  /** Its JSON Pointer in the state, `*` standing for any item of a list or value of a map. */
  id: string
  /** The same place as an author and the assistant write it: `scene.place`. */
  path: string
  /** What the player sees it called: its label, else its path. */
  name: string
  label?: string
  prompt?: string
  kind?: StateKind
  options?: readonly string[]
  min?: number
  max?: number
  /** Where the story starts it, when that is one plain value. */
  initial?: string | number | boolean
  /** card.logic alone writes it: `record` is never offered the field, so guidance for it would reach no one. */
  logic: boolean
  hidden: boolean
  labelAt: Path
  promptAt: Path
}

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v)
const listed = (v: unknown): readonly unknown[] => (Array.isArray(v) ? v : [])
const textIn = (node: Node, key: string) => (typeof node[key] === "string" ? node[key] : undefined)
const marked = ({ node }: Spot) => node["x-authority"] === "logic"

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

/** The places right under one, first declared first: its properties, then what any item or any key holds. */
const childrenOf = (spots: readonly Spot[]): [token: string, spot: Spot][] =>
  spots.flatMap(({ node, at }) => {
    const under = (key: string, token?: string): [string, Spot][] =>
      Object.entries(isNode(node[key]) ? node[key] : {}).flatMap(([k, sub]): [string, Spot][] =>
        isNode(sub) ? [[token ?? k, { node: sub, at: [...at, key, k] }]] : [],
      )
    const any = (key: string): [string, Spot][] =>
      isNode(node[key]) ? [["*", { node: node[key], at: [...at, key] }]] : []
    const elements = listed(node["prefixItems"]).flatMap((sub, i): [string, Spot][] =>
      isNode(sub) ? [[String(i), { node: sub, at: [...at, "prefixItems", String(i)] }]] : [],
    )
    return [
      ...under("properties"),
      ...under("patternProperties", "*"),
      ...any("additionalProperties"),
      ...elements,
      ...any("items"),
    ]
  })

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

const shapeOf = (spots: readonly Spot[]): Pick<StateField, "kind" | "options" | "min" | "max"> => {
  const kinds = new Set(spots.flatMap(kindOf))
  const kind = kinds.size > 1 ? "mixed" : [...kinds][0]
  if (kind === "enum") {
    const values = spots.flatMap(({ node }) => ("const" in node ? [node["const"]] : listed(node["enum"])))
    return { kind, options: values.filter((v) => v !== null).map(String) }
  }
  const bound = (key: string) => spots.map(({ node }) => node[key]).find((v) => typeof v === "number")
  const [min, max] = kind === "number" ? [bound("minimum"), bound("maximum")] : []
  return { ...(kind && { kind }), ...(min !== undefined && { min }), ...(max !== undefined && { max }) }
}

/** Every field of the state, a container before what it holds. An object is its fields, and an item its list: either
 *  is one of its own only where the author gave it words. */
export const stateFields = (state: StateSpec | undefined): StateField[] => {
  if (!state) return []
  const root = state.schema
  const out = new Map<string, StateField>()
  const walk = (from: Spot, tokens: Path, over: { logic: boolean; hidden: boolean }, trail: readonly Node[]): void => {
    const spots = spotsOf(root, from)
    if (!spots.length) return
    const again = spots.some(({ node }) => trail.includes(node))
    const below = again ? [] : childrenOf(spots)
    const shape = shapeOf(spots)
    const itemsOwned =
      shape.kind === "array" && below.some(([token, spot]) => token === "*" && spotsOf(root, spot).some(marked))
    const logic = over.logic || itemsOwned || spots.some(marked)
    const hidden = over.hidden || spots.some(({ node }) => node["x-hidden"] === true)
    const said = (key: string) => {
      const spot = spots.find(({ node }) => textIn(node, key) !== undefined)
      return { text: spot && textIn(spot.node, key), at: (spot ?? spots[0]).at }
    }
    const [label, prompt] = [said("x-label"), said("x-prompt")]
    const id = tokensToPointer(tokens)
    const whole = shape.kind !== "object" && tokens.at(-1) !== "*"
    if (tokens.length && !out.has(id) && (whole || label.text !== undefined || prompt.text !== undefined)) {
      const path = tokens.join(".")
      const initial = tokens.includes("*") ? undefined : getAtPointer(state.initial, id)
      out.set(id, {
        id,
        path,
        name: label.text?.trim() || said("title").text?.trim() || path,
        ...(label.text !== undefined && { label: label.text }),
        ...(prompt.text !== undefined && { prompt: prompt.text }),
        ...shape,
        ...((typeof initial === "string" || typeof initial === "number" || typeof initial === "boolean") && {
          initial,
        }),
        logic,
        hidden,
        labelAt: label.at,
        promptAt: prompt.at,
      })
    }
    const nodes = [...trail, ...spots.map(({ node }) => node)]
    for (const [token, spot] of below) walk(spot, [...tokens, token], { logic, hidden }, nodes)
  }
  walk({ node: root, at: [] }, [], { logic: false, hidden: false }, [])
  return [...out.values()]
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
  const labelled = written(state.schema, field.labelAt, "x-label", word(now.label, field.label))
  const schema = written(labelled, field.promptAt, "x-prompt", word(now.prompt, field.prompt))
  return schema === state.schema ? state : { ...state, schema }
}
