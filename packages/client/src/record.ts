// The readings a client draws, as data: one pure projection per panel, one element kind per data shape.
// `record` is a turn's ledger: the fields it moved and the clues it delivered. `status` is every field at a node,
// grouped by its `x-group`. Both choose a field's element the same way (`reading`): an enum is a step track, an integer
// with both bounds a meter, a list or an object its data drawn as it is, anything else a value row, so no field is lost.
// A meter is one of two by what its number means (runtime card.ts `drawn`, shared with `card check`): a gauge is a
// stock filled from min (hp 0..100), a scale is a point on an axis the card's fiction splits into stages (好感度 -30..100
// with six bands); the cuts come from the bands and the fiction's `when`s, and the field's `x-view` overrides the guess.
// Beside the readings, the rest of what the chrome reads off a node, each its own pure function over the log, the card
// view or the node (one module, no eager node object): the Status dot and the pill's yes/no (`fieldChanged`,
// `marked`), the theaters a node shows or can still be asked for, the input line and its channel, the parent, the
// versions, the scene.
import { drawn } from "@effect-tavern/runtime/src/card.ts"
import type { Cond } from "@effect-tavern/runtime/src/cond.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node, TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import {
  fieldLabel,
  getAtPointer,
  pointerToTokens,
  type CompiledState,
  type ResolvedNode,
} from "@effect-tavern/runtime/src/state.ts"
import {
  isComposerTheater,
  isTheaterEnabled,
  type Catalog,
  type ProductRunMode,
  type Theater,
} from "@effect-tavern/runtime/src/theater.ts"
import { countEffectiveIllustrations, illustrationTheaterIds } from "./illustrations.ts"
import type { Media } from "./media.ts"
import { t } from "./i18n.ts"
import type { CardView } from "@effect-tavern/runtime/src/library.ts"

type JsonSchema = Readonly<Record<string, unknown>>

export type Element =
  | { kind: "steps"; path: string; label: string; options: readonly string[]; was: number; now: number } // enum: indexes into options
  | {
      kind: "meter"
      path: string
      label: string
      min: number
      max: number
      was: number
      now: number
      cuts: readonly number[]
      scale: boolean
    } // integer with both bounds; cuts: the stage thresholds inside (min, max), sorted; scale: a point on an axis, not a stock
  | { kind: "value"; path: string; label: string; was: unknown; now: unknown } // any other scalar
  | { kind: "data"; path: string; label: string; value: unknown; schema?: JsonSchema } // a list or an object, drawn as its value
  | { kind: "clue"; id: string; text: string }

const isData = (node: Pick<ResolvedNode, "kind">) => node.kind === "array" || node.kind === "object"
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
/** What a list gained: the items past its old end when the old list is where it starts (an `x-fold: append`
 *  chronicle), else the list as it now is. */
const gained = (was: unknown, now: unknown): unknown =>
  Array.isArray(was) && Array.isArray(now) && now.length >= was.length && same(now.slice(0, was.length), was)
    ? now.slice(was.length)
    : now

export const reading = (
  f: ResolvedNode,
  was: unknown,
  now: unknown,
  whens: readonly (Cond | undefined)[] = [],
  schema?: JsonSchema,
): Element => {
  const path = f.pointer
  const label = fieldLabel(f)
  if (isData(f)) return { kind: "data", path, label, value: was === now ? now : gained(was, now), schema }
  const d = drawn(f, whens)
  if (d.as === "steps") {
    const options = f.enumValues!.map(String)
    return { kind: "steps", path, label, options, was: options.indexOf(String(was)), now: options.indexOf(String(now)) }
  }
  // a field that comes into being or goes (a nullable object filled, a branch left) has no number at one end: a value row
  if (d.as !== "value" && typeof was === "number" && typeof now === "number")
    return {
      kind: "meter",
      path,
      label,
      min: f.min!,
      max: f.max!,
      was: Number(was),
      now: Number(now),
      cuts: d.cuts,
      scale: d.as === "scale",
    }
  return { kind: "value", path, label, was, now }
}

/** The conditions a meter's stages come from: the fiction variants' `when` (`reading`'s cuts). */
export const whens = (view: Pick<CardView, "fiction"> | null | undefined) => view?.fiction.map((f) => f.when) ?? []

const under = (a: string, b: string) => a === b || a.startsWith(b + "/")
/** The fields a turn moved, in the card's order: every shown field a patch wrote, wrote under or replaced whole, at the
 *  state after it, then each field of the state before it that the turn left (a branch it switched away from), then any
 *  path no field covers as a value of its own. Hidden fields are not in the detail's states. */
export const fields = (
  compiled: CompiledState,
  detail: Pick<TurnDetail, "patches" | "beforeState" | "afterState">,
  whens: readonly (Cond | undefined)[] = [],
): Element[] => {
  const touched = (p: string) => (f: ResolvedNode) => under(p, f.pointer) || under(f.pointer, p)
  const after = compiled.fieldsAt(detail.afterState).filter((f) => !f.annotations.hidden)
  const left = compiled
    .fieldsAt(detail.beforeState)
    .filter((f) => !f.annotations.hidden && !after.some((a) => touched(a.pointer)(f)))
  const shown = [...after, ...left]
  const out = shown
    .filter((f) => detail.patches.some((op) => touched(op.path)(f)))
    .map((f) =>
      reading(
        f,
        getAtPointer(detail.beforeState, f.pointer),
        getAtPointer(detail.afterState, f.pointer),
        whens,
        f.jsonSchema().schema,
      ),
    )
  const loose = [...new Set(detail.patches.map((op) => op.path))].filter((p) => !shown.some(touched(p)))
  for (const path of loose)
    out.push({
      kind: "value",
      path,
      label: pointerToTokens(path).join("."),
      was: getAtPointer(detail.beforeState, path),
      now: getAtPointer(detail.afterState, path),
    })
  return out
}
export const fieldChanged = (node: Node): boolean => node.changeSummary.patches > 0

/** Theater presentation declarations carried by the card view. */
export type Declared = Pick<Theater, "id" | "label" | "schema" | "on" | "trigger" | "surface"> & {
  readonly mode?: ProductRunMode
}

/** A card's 小剧场: its theaters drawn on the page, not the ones offered above the input box. */
export const theater = <P extends Declared>(theaters: readonly P[]): P[] =>
  theaters.filter((p) => !isComposerTheater(p))

/** What the card declares of its theaters, and the one offered above the input box (runtime layer.ts `composerSlot`). */
type Offer = { readonly theaters: readonly Declared[]; readonly composerSlot?: Declared["id"] }

/** A node's next-input suggestions: what the one composer theater offered there answered. */
export const suggestions = (
  layer: Offer | undefined,
  node: { readonly theater: Readonly<Record<string, unknown>> },
): string[] => {
  const v = layer?.composerSlot && node.theater[layer.composerSlot]
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []
}

/** The products a node can still be asked for: ordinary theaters once, consumed products through the demand menu, and
 *  composer products at the head so their options can be generated or rerolled where they are shown. */
export const demandable = (
  layer: Offer,
  node: { readonly prose?: string; readonly theater: Readonly<Record<string, unknown>> },
  media?: Media | null,
  catalogs?: readonly Catalog[],
  consumedIds?: ReadonlySet<string>,
  head = false,
): { value: Declared["id"]; label: string }[] => {
  const illustIds = illustrationTheaterIds(media)
  // read at the head alone: a switch of the slot is no news to the turns before it
  const slot = head ? layer.composerSlot : undefined
  return layer.theaters
    .filter((p) => {
      if (isComposerTheater(p))
        return (slot !== undefined && p.id === slot) || (Boolean(consumedIds?.has(p.id)) && isTheaterEnabled(p))
      if (!isTheaterEnabled(p)) return false
      if (illustIds.has(p.id)) {
        return countEffectiveIllustrations(p, { prose: node.prose ?? "", theater: node.theater }, catalogs) === 0
      }
      return node.theater[p.id] === undefined || Boolean(consumedIds?.has(p.id))
    })
    .map((p) => ({ value: p.id, label: p.label ?? p.id }))
}

/** A turn's ledger: the fields it moved and the clues it delivered. Its 小剧场 are drawn on the page, not here. */
export const record = (
  compiled: CompiledState,
  detail: Pick<TurnDetail, "patches" | "beforeState" | "afterState" | "deliveries">,
  whens: readonly (Cond | undefined)[] = [],
): Element[] => [
  ...fields(compiled, detail, whens),
  ...detail.deliveries.map((d): Element => ({ kind: "clue", id: d.resourceId, text: d.text })),
]

/** Does the card have a 读数 page at all: a shown field, or declared portrait slots. Without one the page's key is not
 *  drawn (shell.tsx `Keys`). */
export const hasReadings = (view: CardView | null | undefined): boolean =>
  !!view && (view.facets.fields || Boolean(view.media?.portraits?.length))

/** Is the ledger non-empty: the one rule for drawing a turn's Record pill. */
export const marked = (node: Node): boolean => node.changeSummary.patches > 0 || node.changeSummary.deliveries > 0

/** Every shown field at a state (the branch each value is in, a list or a map whole), in the card's order, grouped by
 *  `x-group` in order of first appearance; ungrouped fields come first under no name. */
export const status = (
  compiled: CompiledState,
  state: unknown,
  whens: readonly (Cond | undefined)[] = [],
): { group?: string; items: Element[] }[] => {
  const groups = new Map<string | undefined, Element[]>([[undefined, []]])
  for (const f of compiled.fieldsAt(state)) {
    if (f.annotations.hidden) continue
    const v = getAtPointer(state, f.pointer)
    const group = f.annotations.group
    let bucket = groups.get(group)
    if (!bucket) {
      bucket = []
      groups.set(group, bucket)
    }
    bucket.push(reading(f, v, v, whens, f.jsonSchema().schema))
  }
  return [...groups].filter(([, items]) => items.length).map(([group, items]) => (group ? { group, items } : { items }))
}

/** A turn's title under the card's `heading` reference (a state path); absent when nothing is there. */
export const heading = (_ref: string | undefined, node: Node, _log?: L.Log<Node>): string | undefined => node.heading

/** The player's line on a turn: the act's text, else the note; a greeting has none. */
export const lineOf = (node: Node): string =>
  node.input.text || node.input.note || node.invocations.map((i) => i.title || t("prompts.untitled")).join(" · ")

/** Which channel a turn's input took (GLOSSARY Channel): an act, a note, both, or neither (the greeting). */
export const channelOf = (node: Node): "act" | "note" | "both" | "invoke" | "greeting" => {
  const { text, note } = node.input
  return text && note ? "both" : text ? "act" : note ? "note" : node.invocations.length ? "invoke" : "greeting"
}

/** A node's parent in the log; a root has none. */
export const parentOf = (log: L.Log<Node>, node: Node): Node | undefined =>
  node.parent === null ? undefined : log.nodes.get(node.parent)

const sameInput = (a: Node["input"], b: Node["input"]): boolean => {
  if (a === b) return true
  if (a.text !== b.text || a.note !== b.note) return false
  const ai = a.invoke
  const bi = b.invoke
  if (ai === bi) return true
  if (!ai || !bi || ai.length !== bi.length) return false
  for (let i = 0; i < ai.length; i++) if (ai[i] !== bi[i]) return false
  return true
}

/** A turn's versions: its parent's children in id order, where it stands among them, and whether they differ in the
 *  player's input (then a version is told apart by its line, otherwise by its prose). */
export const versions = (
  log: L.Log<Node> | undefined,
  node: Node,
  siblings?: readonly Node[],
): { list: readonly Node[]; index: number; varied: boolean } => {
  const list = siblings ?? (log ? L.children(log, node.parent) : [node])
  if (list.length <= 1) {
    return { list, index: list[0]?.id === node.id ? 0 : -1, varied: false }
  }
  const first = list[0].input
  let varied = false
  for (let i = 1; i < list.length; i++) {
    if (!sameInput(list[i].input, first)) {
      varied = true
      break
    }
  }
  return {
    list,
    index: list.findIndex((s) => s.id === node.id),
    varied,
  }
}

/** What tells versions apart: each text from the sentence where they stop being the same (rolls of one line often
 *  open alike), marked with an ellipsis when that is not its start. */
export const apart = (texts: readonly string[]): string[] => {
  const a = texts[0]
  if (a === undefined || texts.length < 2) return [...texts]
  let k = 0
  while (k < a.length && texts.every((t) => t[k] === a[k])) k++
  const cut = k && Math.max(...["。", "！", "？", "!", "?", ".", "\n"].map((c) => a.lastIndexOf(c, k - 1))) + 1
  return texts.map((t) => (cut ? "…" : "") + t.slice(cut).replace(/^[\s”’」』）)"']+/, ""))
}

/** A turn's scene: its heading where it differs from its parent's (the first turn under a new title); else none. */
export const sceneOf = (ref: string | undefined, log: L.Log<Node>, node: Node): string | undefined => {
  const h = heading(ref, node, log)
  const p = parentOf(log, node)
  return h !== undefined && (!p || heading(ref, p, log) !== h) ? h : undefined
}
