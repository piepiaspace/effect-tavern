// The readings a client draws, as data: one pure projection per panel, one element kind per data shape.
// `record` is a turn's ledger: only what it changed, and its world products' new values. `status` is the
// full table at a node, grouped by the fields' `group`. Both choose a field's element the same way (`reading`): an enum
// is a step track, an int with both bounds a meter, anything else (an int bounded on one side, a number, a boolean) a
// value row, so no field is lost: that row is where a missing display declaration shows itself concretely. A meter is
// one of two by what its number means (runtime card.ts `drawn`, shared with `card check`): a gauge is a stock filled
// from min (hp 0..100), a scale is a point on an axis the card's fiction splits into stages (好感度 -30..100 with six
// bands); the cuts come from the bands' `when`, and the card's `view` overrides the guess.
// Beside the readings, the rest of what the chrome reads off a node, each its own pure function over the log, the card
// view or the node (one module, no eager node object): the field
// rows alone, the Status dot and the pill's yes/no (`fields`, `fieldChanged`, `marked`), a product's kind (`kindOf`), the input line and its channel, the parent,
// the versions, the scene.
import { drawn, type Check, type Field, type Rules, type State } from "@effect-tavern/runtime/src/card.ts"
import type { Cond } from "@effect-tavern/runtime/src/cond.ts"
import { composer, kindOf, type Catalog, type Product, type Shape } from "@effect-tavern/runtime/src/product.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node, TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import { countEffectiveIllustrations, illustrationTheaterIds, type Media } from "./media.ts"
import { t } from "./i18n.ts"
import type { CardView } from "./store.ts"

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
    } // int with both bounds; cuts: the stage thresholds inside (min, max), sorted; scale: a point on an axis, not a stock
  | { kind: "value"; path: string; label: string; was: State[string]; now: State[string] } // any other change
  | { kind: "check"; check: Check }
  | { kind: "clue"; id: string; text: string }
  | {
      kind: "product"
      id: string
      label: string
      shape: Shape
      value: unknown
      change: "insert" | "patch" | "remove" | "replace"
    } // a world product's value this turn, drawn by its shape

export const reading = (
  f: Field,
  was: State[string],
  now: State[string],
  whens: readonly (Cond | undefined)[] = [],
): Element => {
  const label = f.label ?? f.path
  const d = drawn(f, whens)
  if (d.as === "steps")
    return {
      kind: "steps",
      path: f.path,
      label,
      options: f.options!,
      was: f.options!.indexOf(String(was)),
      now: f.options!.indexOf(String(now)),
    }
  if (d.as !== "value")
    return {
      kind: "meter",
      path: f.path,
      label,
      min: f.min!,
      max: f.max!,
      was: Number(was),
      now: Number(now),
      cuts: d.cuts,
      scale: d.as === "scale",
    }
  return { kind: "value", path: f.path, label, was, now }
}

/** The conditions a meter's stages come from: the fiction variants' `when` (`reading`'s cuts). */
export const whens = (view: Pick<CardView, "fiction"> | null | undefined) => view?.fiction.map((f) => f.when) ?? []

/** Field deltas are computed on the server, including root initial values. */
export const fields = (rules: Rules, detail: TurnDetail, whens: readonly (Cond | undefined)[] = []): Element[] =>
  detail.fieldChanges.flatMap((c) => {
    const f = rules.fields.find((f) => f.path === c.path && !f.hidden)
    return f ? [reading(f, c.was, c.now, whens)] : []
  })
export const fieldChanged = (node: Node): boolean => node.changeSummary.fields > 0

/** Product presentation declarations carried by the card view. */
export type Declared = Pick<
  Product,
  "id" | "label" | "shape" | "fold" | "feed" | "recall" | "role" | "on" | "trigger" | "surface"
>

/** A card's 小剧场: its theater products (`kindOf`) drawn on the page, not the ones offered above the input box. */
export const theater = <P extends Declared>(products: readonly P[]): P[] =>
  products.filter((p) => kindOf(p) === "theater" && !composer(p))

/** A node's next-input suggestions: every item of the composer lists it holds, in the card's product order. */
export const suggestions = (
  products: readonly Declared[] | undefined,
  node: { readonly theater: Readonly<Record<string, unknown>> },
  consumedIds?: ReadonlySet<string>,
): string[] =>
  (products ?? []).flatMap((p) => {
    if (consumedIds?.has(p.id)) return []
    const v = node.theater[p.id]
    return kindOf(p) === "theater" && composer(p) && Array.isArray(v) ? v.filter((x) => typeof x === "string") : []
  })

/** The 小剧场 a node can still be asked for (the `demand` action): theater, enabled on this card (`on !== false`), and
 *  either not on the node yet or rendered via a custom view (which carries no `.theater` dice button of its own);
 *  illustration-bound theater products stay demandable whenever they have 0 effective in-range rows (`undefined`,
 *  empty `[]`, or out-of-range rows), moving re-roll to `.illust` once rendered. */
export const demandable = (
  products: readonly Declared[],
  node: { readonly prose?: string; readonly theater: Readonly<Record<string, unknown>> },
  media?: Media | null,
  catalogs?: readonly Catalog[],
  consumedIds?: ReadonlySet<string>,
): { value: Declared["id"]; label: string }[] => {
  const illustIds = illustrationTheaterIds(media)
  return theater(products)
    .filter((p) => {
      if (p.on === false) return false
      if (illustIds.has(p.id)) {
        return countEffectiveIllustrations(p, { prose: node.prose ?? "", theater: node.theater }, catalogs) === 0
      }
      return node.theater[p.id] === undefined || Boolean(consumedIds?.has(p.id))
    })
    .map((p) => ({ value: p.id, label: p.label ?? p.id }))
}

/** A product's kind: one definition, the server's export reads it too. */
export { kindOf }

/** A value this turn: present, and not an empty list or table (`[]` is "no item this turn"); a text or record counts
 *  by presence. */
export const fresh = (v: unknown) => v !== undefined && !(Array.isArray(v) && v.length === 0)

/** A turn's ledger: what it changed (field rows, checks, clues delivered) and the world products' new values or
 *  rows. The model's chronicle (context) and the player's 小剧场 (theater) are not in it. */
export const record = (
  rules: Rules,
  detail: TurnDetail,
  products: readonly Declared[] = [],
  whens: readonly (Cond | undefined)[] = [],
): Element[] => {
  const out: Element[] = fields(rules, detail, whens)
  for (const check of detail.checks) out.push({ kind: "check", check })
  for (const d of detail.deliveries) out.push({ kind: "clue", id: d.resourceId, text: d.text })
  for (const c of detail.productChanges) {
    const p = products.find((p) => p.id === c.id)
    if (p) out.push({ kind: "product", ...c, label: p.label ?? c.id, shape: p.shape })
  }
  return out
}

/** Does the card have a 读数 page at all: a shown field, a world product, or declared portrait slots. Without one the
 *  page's key is not drawn (shell.tsx `Keys`). */
export const hasReadings = (view: CardView | null | undefined): boolean =>
  !!view &&
  (view.rules.fields.some((f) => !f.hidden) ||
    view.layer.products.some((p) => kindOf(p) === "world") ||
    Boolean(view.media?.portraits?.length))

/** Is the ledger non-empty: the one rule for drawing a turn's Record pill. */
export const marked = (node: Node): boolean => Object.values(node.changeSummary).some((n) => n > 0)

/** Every field at a state, in the card's order, grouped by `group` in order of first appearance; ungrouped fields
 *  come first under no name. */
export const status = (
  rules: Rules,
  state: State,
  whens: readonly (Cond | undefined)[] = [],
): { group?: string; items: Element[] }[] => {
  const groups = new Map<string | undefined, Element[]>([[undefined, []]])
  for (const f of rules.fields) {
    if (f.hidden) continue
    const v = state[f.path]
    let bucket = groups.get(f.group)
    if (!bucket) {
      bucket = []
      groups.set(f.group, bucket)
    }
    bucket.push(reading(f, v, v, whens))
  }
  return [...groups].filter(([, items]) => items.length).map(([group, items]) => (group ? { group, items } : { items }))
}

/** A turn's title under the card's `heading` reference: a field path, else `<product>.<key>`; absent when nothing is there. */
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
  log: L.Log<Node>,
  node: Node,
  siblings?: readonly Node[],
): { list: readonly Node[]; index: number; varied: boolean } => {
  const list = siblings ?? L.children(log, node.parent)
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
