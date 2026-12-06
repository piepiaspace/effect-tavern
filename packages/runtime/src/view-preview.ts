// A card's in-stream views read offline (`tavern card view --views`): what each view binds to on one node, as structured
// reports and text. Pure and browser-safe; the CLI builds the node through a real session (support/scenario.ts) and
// hands it in as the reader receives it (session `timelineNode`, `cardView`). Every rule of what a view shows comes from
// view-bindings.ts, the functions the client's ViewBlock (packages/client/src/view-shell.tsx) draws with, so the report
// cannot drift from the app. Whether a view is mounted (`viewMount`) is view-shell.ts's, the reader's own.
import { resolveCatalogUrl, type MediaVariantTarget } from "./media.ts"
import type { Catalog, Product } from "./product.ts"
import type { TimelineNode } from "./projection.ts"
import {
  accessibleName,
  contentDirective,
  readPath,
  rowAliases,
  rowScope,
  truth,
  viewBindings,
  visibleElement,
  type Scope,
} from "./view-bindings.ts"
import {
  residency,
  viewApplies,
  viewMount,
  type CompiledView,
  type MountReason,
  type TemplateNode,
} from "./view-shell.ts"

export interface PreviewInput {
  views: readonly CompiledView[]
  node: TimelineNode
  /** `cardView(card, rows)`'s `layer.products`, `layer.names` and `catalogs`: what the client draws a view by. */
  products: readonly (Pick<Product, "id" | "shape"> & Partial<Pick<Product, "role" | "on" | "trigger">>)[]
  fields?: readonly import("./card.ts").Field[]
  names: import("./names.ts").Names
  catalogs: readonly Catalog[] | undefined
  /** The node is the line's head and settled: a `latest` view mounts only there. */
  head: boolean
  /** The node is an opening (no turn ran): no theater product can hold a value yet. */
  opening: boolean
}

/** A value, typed and short: `"雨"`, `2`, `true`, `[3 rows]`, `{aboard, moor}`, `undefined`. */
export const describe = (v: unknown): string => {
  if (v === undefined) return "undefined"
  if (v === null) return "null"
  if (typeof v === "string") return JSON.stringify(v.length > 40 ? v.slice(0, 39) + "…" : v)
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  if (Array.isArray(v)) {
    const rows = v.length && v.every((x) => typeof x === "object" && x !== null && !Array.isArray(x))
    return `[${v.length} ${rows ? (v.length === 1 ? "row" : "rows") : v.length === 1 ? "item" : "items"}]`
  }
  if (typeof v === "object") return keysOf(v)
  return typeof v
}
const keysOf = (v: object) => {
  const keys = Object.keys(v)
  return `{${keys.slice(0, 8).join(", ")}${keys.length > 8 ? ", …" : ""}}`
}
const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v)
const scalar = (v: unknown) => (["string", "boolean", "number"].includes(typeof v) ? String(v) : undefined)
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

export type Directive =
  | "data-text"
  | "data-if"
  | "data-unless"
  | "data-each"
  | "data-media"
  | "data-fill"
  | `data-attr-${string}`
  | `data-var-${string}`
export interface Binding {
  tag: string
  depth: number // element nesting in the template, 0 at the top
  directive: Directive
  path: string // as written
  type: string // the resolved value's: string number boolean array object null undefined
  value: string // `describe` of it
  raw?: string | number | boolean | null // the value itself when it is a scalar or null
  /** False when an enclosing `data-if`/`data-unless`/`data-each` keeps this element out on this node. */
  shown: boolean
  /** Read inside a `data-each` row: the list's path and which row (the first; rows are alike). */
  row?: { each: string; index: number }
  /** What the directive does with the value, in a few words: "renders empty for an object", "hides" … */
  effect?: string
  rows?: number // data-each
  rowKeys?: string[] // data-each: the first row's keys
  media?: { catalog: string; item: string; url?: string } | null // data-media: the hit, or null for no hit
  /** data-fill: the words a press puts in the composer, and why the button is disabled here (absent: live). */
  fill?: { text: string; disabled?: FillReason }
}
/** Why a view's fill button is drawn disabled: not on the head (the latest turn), nothing but blank at its path, or no
 *  accessible name with this data. The client also disables it while a turn is in flight, which a preview never is. */
export type FillReason = "not-latest" | "blank" | "unnamed"
export type Reason = MountReason
export interface ViewReport {
  id: string
  label?: string
  residency: "latest" | "turn"
  when?: boolean // the `when` guard holds here (absent: the view has none)
  consumes: { id: string; value: boolean; type: string }[]
  mounted: boolean
  reason?: Reason
  notes: string[]
  bindings: Binding[]
  scope: ScopeShape
}
export interface ScopeShape {
  consts: string[]
  derived: string[] | null
  fields: string[] | null // null: a latest view reads them from latestContext, a turn view from the node; absent when neither
  world: Record<string, string> | null // product id → its shape as a view sees it; null for a turn view
  theater: Record<string, string>
  media: string[]
  names: string[]
  value?: string // when the view consumes exactly one product
  aliases?: string[] // a single consumed record's keys, addressable bare
}

/** The view's bindings on this node, in the client's terms (latest views read the head's fields and world). */
const bindingsOf = (input: PreviewInput, view: CompiledView) => {
  const context = residency(view) === "latest" ? input.node.latestContext : undefined
  return viewBindings({
    view,
    node: input.node,
    products: input.products,
    names: input.names,
    fields: input.fields,
    ...(context && { context }),
  })
}

/** Whether the reader mounts `view` on this node, and why not: view-shell.ts `viewMount`, as the client's
 *  `eligibleNodeViews` and the session decide it. */
export const mountOf = (
  view: CompiledView,
  node: TimelineNode,
  head: boolean,
): { mounted: boolean; when?: boolean; reason?: Reason } => {
  const applies = viewApplies(view, node)
  const reason = viewMount(view, { applies, head, theater: node.theater })
  return { mounted: !reason, ...(view.when && { when: applies }), ...(reason && { reason }) }
}

/** A view's fill button on this node, as the client draws it: what a press fills, and why it is disabled if it is. */
const fillOf = (
  n: Exclude<TemplateNode, string>,
  scope: Scope,
  latest: boolean,
): { text: string; disabled?: FillReason } => {
  const text = scalar(readPath(scope, n.attrs["data-fill"])) ?? ""
  const disabled: FillReason | undefined = !latest
    ? "not-latest"
    : !text.trim()
      ? "blank"
      : accessibleName(n, scope) === ""
        ? "unnamed"
        : undefined
  return { text, ...(disabled && { disabled }) }
}

/** Every binding of the template in order, resolved against the scope the client would build. A `data-each` body is
 *  read in its first row's scope (and with no rows, against nothing, marked not shown). */
export const bindingReport = (
  view: CompiledView,
  bindings: ReturnType<typeof viewBindings>,
  catalogs: readonly Catalog[] | undefined,
  latest = false,
): Binding[] => {
  const out: Binding[] = []
  const visit = (
    nodes: TemplateNode[],
    scope: Scope,
    aliases: Record<string, string>,
    depth: number,
    shown: boolean,
    row?: Binding["row"],
  ) => {
    for (const n of nodes) {
      if (typeof n === "string") continue
      const a = n.attrs
      const add = (directive: Directive, path: string, value: unknown, extra: Partial<Binding> = {}) =>
        out.push({
          tag: n.tag,
          depth,
          directive,
          path,
          type: typeOf(value),
          value: describe(value),
          ...((value === null || scalar(value) !== undefined) && { raw: value as string | number | boolean | null }),
          shown,
          ...(row && { row }),
          ...extra,
        })
      for (const d of ["data-if", "data-unless"] as const)
        if (a[d]) {
          const v = readPath(scope, a[d])
          add(d, a[d], v, { effect: truth(v) === (d === "data-if") ? "shows" : "hides" })
        }
      const visible = shown && visibleElement(a, scope)
      if (a["data-fill"] !== undefined) {
        const fill = fillOf(n, scope, latest)
        add("data-fill", a["data-fill"], readPath(scope, a["data-fill"]), {
          fill,
          effect: fill.disabled
            ? `disabled: ${fillWords[fill.disabled]}`
            : `fills the composer with ${JSON.stringify(fill.text.length > 40 ? fill.text.slice(0, 39) + "…" : fill.text)}`,
        })
      }
      for (const [key, path] of Object.entries(a)) {
        if (key.startsWith("data-attr-")) {
          const v = readPath(scope, path)
          const s = scalar(v)
          add(key as Directive, path, v, {
            effect: s === undefined ? "not a scalar: attribute left out" : `data-${key.slice(10)}=${JSON.stringify(s)}`,
          })
        } else if (key.startsWith("data-var-")) {
          const v = readPath(scope, path)
          add(key as Directive, path, v, {
            effect: finite(v) ? `--${key.slice(9)}: ${v}` : "not a finite number: dropped",
          })
        }
      }
      const directive = contentDirective(a)
      if (directive === "text") {
        const v = readPath(scope, a["data-text"])
        add("data-text", a["data-text"], v, {
          effect:
            v !== null && typeof v === "object"
              ? `renders empty for ${Array.isArray(v) ? "an array" : "an object"}`
              : v === undefined || v === null
                ? "renders empty"
                : undefined,
        })
      } else if (directive === "media") {
        const target = bindings.image(a["data-media"], aliases)
        const url = target && safeUrl(catalogs, target)
        const entry = target && catalogs?.find((c) => c.id === target.catalog)?.items.find((i) => i.id === target.item)
        add("data-media", a["data-media"], target ? `${target.catalog}/${target.item}` : undefined, {
          value: target ? `${target.catalog}/${target.item}` : "no hit",
          type: target ? "image" : "undefined",
          media: target ? { catalog: target.catalog, item: target.item, ...(url && { url }) } : null,
          effect: !target
            ? "element left out"
            : !entry
              ? "item not in its catalog: element left out"
              : url
                ? undefined
                : "no file for this item: the frame shows its label",
        })
      } else if (directive === "each") {
        const path = a["data-each"]
        const items = readPath(scope, path)
        const list = Array.isArray(items) ? items : []
        const first = list[0]
        add("data-each", path, items, {
          rows: list.length,
          ...(first !== null && typeof first === "object" && !Array.isArray(first) && { rowKeys: Object.keys(first) }),
          ...(!Array.isArray(items) && { effect: "not a list: renders nothing" }),
        })
        const alias = a["data-as"]
        visit(
          n.children,
          list.length ? rowScope(scope, alias, first, 0) : scope,
          list.length ? rowAliases(aliases, alias, path, 0) : aliases,
          depth + 1,
          visible && list.length > 0,
          { each: path, index: 0 },
        )
        continue
      }
      visit(n.children, scope, aliases, depth + 1, visible, row)
    }
  }
  visit(view.tree, bindings.scope, bindings.aliases, 0, true)
  return out
}
const safeUrl = (catalogs: readonly Catalog[] | undefined, target: MediaVariantTarget) => {
  try {
    return resolveCatalogUrl(catalogs, target)
  } catch {
    return undefined
  }
}

const shapeOfValue = (v: unknown): string => {
  if (Array.isArray(v)) {
    const first = v.find((x) => x !== null && typeof x === "object")
    return first ? `${describe(v)} of ${keysOf(first)}` : describe(v)
  }
  return describe(v)
}
/** What the view can address on this node, top level: the keys a path may start with and what each holds. */
const scopeShape = (view: CompiledView, scope: Scope, aliases: Record<string, string>): ScopeShape => {
  const obj = (v: unknown) => (v && typeof v === "object" ? (v as Scope) : undefined)
  const fields = obj(scope.fields)
  const world = obj(scope.world)
  return {
    fields: fields ? Object.keys(fields) : null,
    world: world ? Object.fromEntries(Object.entries(world).map(([k, v]) => [k, shapeOfValue(v)])) : null,
    theater: Object.fromEntries(Object.entries(obj(scope.theater) ?? {}).map(([k, v]) => [k, shapeOfValue(v)])),
    consts: Object.keys(obj(scope.consts) ?? {}),
    derived: residency(view) === "latest" && world ? Object.keys(obj(scope.derived) ?? {}) : null,
    media: Object.keys(obj(scope.media) ?? {}),
    names: Object.keys(obj(scope.names) ?? {}),
    ...(view.consumes?.length === 1 && { value: shapeOfValue(scope.value) }),
    ...(Object.keys(aliases).length && { aliases: Object.keys(aliases) }),
  }
}

/** Each view of the card, in its order, read on one node. */
export const previewViews = (input: PreviewInput): ViewReport[] =>
  input.views.map((view) => {
    const b = bindingsOf(input, view)
    const m = mountOf(view, input.node, input.head)
    const consumes = (view.consumes ?? []).map((id) => ({
      id,
      value: input.node.theater[id] !== undefined,
      type: typeOf(input.node.theater[id]),
    }))
    const notes: string[] = []
    const readsTheater = (nodes: TemplateNode[]): boolean =>
      nodes.some(
        (n) =>
          typeof n !== "string" &&
          (Object.entries(n.attrs).some(
            ([k, v]) => k.startsWith("data-") && k !== "data-fit" && k !== "data-open" && /^(theater|value)\b/.test(v),
          ) ||
            readsTheater(n.children)),
      )
    if (input.opening && (consumes.length || readsTheater(view.tree)))
      notes.push("opening node: theater products exist only after a turn; play a scenario (--scenario) to see them")
    for (const c of consumes) {
      const p = input.products.find((p) => p.id === c.id)
      if (!c.value && p && (!p.on || p.trigger === "demand"))
        notes.push(
          `${c.id} is made only when the player asks for it (${p.on ? "trigger: demand" : "on: false"}); a scenario never asks`,
        )
    }
    return {
      id: view.id,
      ...(view.label && { label: view.label }),
      residency: residency(view),
      ...(m.when !== undefined && { when: m.when }),
      consumes,
      mounted: m.mounted,
      ...(m.reason && { reason: m.reason }),
      notes,
      bindings: bindingReport(view, b, input.catalogs, input.head),
      scope: scopeShape(view, b.scope, b.aliases),
    }
  })

const fillWords: Record<FillReason, string> = {
  "not-latest": "a fill button is live only on the latest turn",
  blank: "nothing but blank at its path",
  unnamed: "it has no accessible name with this data",
}
const reasonWords: Record<Reason, string> = {
  "guard-false": "its when guard does not hold",
  "turn-nothing": "a turn view with nothing to show: none of its consumed products has a value on this node",
  "latest-not-head": "a latest view shows only on the head",
}

/** The report as text, one block per view (the `card view` voice). */
export const previewText = (reports: readonly ViewReport[]): string => {
  const out: string[] = []
  for (const r of reports) {
    out.push("", `── view ${r.id}${r.label ? ` ${r.label}` : ""} ──`)
    const consumes = r.consumes.length
      ? r.consumes.map((c) => `${c.id} (${c.value ? c.type : "no value"})`).join(", ")
      : "nothing"
    out.push(
      `residency ${r.residency}  when ${r.when === undefined ? "(none)" : r.when ? "holds" : "does not hold"}  consumes ${consumes}`,
    )
    out.push(r.mounted ? "mounted here" : `not mounted here: ${reasonWords[r.reason!]}`)
    for (const n of r.notes) out.push(`note: ${n}`)
    out.push("bindings")
    if (!r.bindings.length) out.push("  (none)")
    const left = (b: Binding) => `${"  ".repeat(b.depth + 1)}<${b.tag}> ${b.directive} ${b.path}`
    const width = Math.min(48, Math.max(0, ...r.bindings.map((b) => cells(left(b)))))
    for (const b of r.bindings) {
      const marks = [
        b.directive === "data-each" && b.rowKeys ? `row ${keysOfList(b.rowKeys)}` : undefined,
        b.media?.url,
        b.effect,
        b.row ? `row ${b.row.index + 1} of ${b.row.each}` : undefined,
        b.shown ? undefined : "not shown",
      ].filter(Boolean)
      const value = b.value === "undefined" ? "undefined (nothing at this path)" : b.value
      const said = left(b)
      out.push(
        `${said}${" ".repeat(Math.max(0, width - cells(said)))}  → ${value}${marks.length ? `  · ${marks.join(" · ")}` : ""}`,
      )
    }
    const s = r.scope
    out.push("scope")
    if (s.derived?.length) out.push("  derived  " + s.derived.join(", "))
    if (s.consts.length) out.push("  consts   " + s.consts.join(", "))
    out.push(`  fields   ${s.fields ? s.fields.join(" ") || "(none)" : "(none)"}`)
    out.push(
      `  world    ${
        s.world
          ? Object.entries(s.world)
              .map(([k, v]) => `${k} ${v}`)
              .join("; ") || "(none)"
          : "absent for a turn view"
      }`,
    )
    out.push(
      `  theater  ${
        Object.entries(s.theater)
          .map(([k, v]) => `${k} ${v}`)
          .join("; ") || "(none on this node)"
      }`,
    )
    out.push(`  media    ${s.media.join(" ") || "(none)"}`)
    out.push(`  names    ${s.names.join(" ") || "(none)"}`)
    if (s.value !== undefined) out.push(`  value    ${s.value}`)
    if (s.aliases) out.push(`  aliases  ${s.aliases.join(" ")} (the consumed record's keys, bare)`)
  }
  if (reports.some((r) => r.scope.world && Object.values(r.scope.world).some((v) => v.includes("{entityId"))))
    out.push("", "A world table reaches a view as an array of { entityId, ...columns }.")
  return out.join("\n")
}
const keysOfList = (keys: readonly string[]) => `{${keys.join(", ")}}`
/** Terminal columns: a CJK or fullwidth character takes two. */
const cells = (s: string) =>
  s.length +
  (s.match(/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/g)?.length ??
    0)
