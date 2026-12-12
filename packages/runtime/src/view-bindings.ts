import { SchemaRepresentation, type Schema } from "effect"
import type { MediaVariantTarget, NodeMedia } from "./media.ts"
import { expand, type Names } from "./names.ts"
import {
  compileJsonSchema,
  deref,
  fieldMeta,
  mergeAnnotations,
  pointerToTokens,
  readScopePath,
  readAnnotations,
  repAnnotations,
  type CompiledState,
} from "./state.ts"
import { DEFAULT_THEATER_SCHEMA, type Theater } from "./theater.ts"
import type { CompiledView, ConstValue, TemplateNode } from "./view-shell.ts"

export type Scope = Record<string, unknown>

export const VIEW_ROOTS = new Set(["value", "names", "media", "state", "theater", "consts", "meta", "derived"])

export const readPath = (scope: Scope, path: string): unknown => {
  if (Object.hasOwn(scope, path)) return scope[path]
  const tokens = pointerToTokens(path)
  if (!tokens.length) return scope
  if (["state", "fields", "derived", "lore", "meta"].includes(tokens[0])) return readScopePath(scope, path)
  let cur: unknown = scope
  for (const token of tokens) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined
    if (Array.isArray(cur)) {
      if (token === "length") {
        cur = cur.length
        continue
      }
      const idx = Number(token)
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined
      cur = cur[idx]
    } else if (Object.hasOwn(cur, token)) {
      cur = (cur as Scope)[token]
    } else {
      return undefined
    }
  }
  return cur
}

export const truth = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v))

// Collect image references strictly from schema nodes annotated with `x-catalog`.
function schemaImages(
  rep: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
  value: unknown,
  path: string,
  inheritedCatalog?: string,
  seen = new Set<string>(),
): { catalog: string; item: string; path: string }[] {
  if (value === null || value === undefined) return []
  if (rep._tag === "Reference") {
    if (seen.has(rep.$ref)) return []
    const target = refs[rep.$ref]
    if (!target) return []
    const nextSeen = new Set(seen)
    nextSeen.add(rep.$ref)
    return schemaImages(target, refs, value, path, inheritedCatalog, nextSeen)
  }
  const cur = deref(rep, refs)
  const ann = readAnnotations(repAnnotations(cur))
  const catalog = inheritedCatalog ?? ann.catalog
  if (catalog && typeof value === "string") return [{ catalog, item: value, path }]
  if (cur._tag === "Arrays" && Array.isArray(value)) {
    return value.flatMap((item, i) => {
      const elRep = i < cur.elements.length ? cur.elements[i].type : cur.rest[0]
      return elRep ? schemaImages(elRep, refs, item, `${path}.${i}`, undefined, seen) : []
    })
  }
  if (cur._tag === "Objects" && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Scope
    const out: { catalog: string; item: string; path: string }[] = []
    for (const prop of cur.propertySignatures) {
      const key = String(prop.name)
      if (!Object.hasOwn(obj, key)) continue
      const propAnn = mergeAnnotations(
        readAnnotations(prop.annotations),
        readAnnotations(repAnnotations(deref(prop.type, refs))),
      )
      out.push(...schemaImages(prop.type, refs, obj[key], `${path}.${key}`, propAnn.catalog, seen))
    }
    if (cur.indexSignatures.length > 0) {
      const declared = new Set(cur.propertySignatures.map((p) => String(p.name)))
      for (const [k, v] of Object.entries(obj)) {
        if (declared.has(k)) continue
        out.push(...schemaImages(cur.indexSignatures[0].type, refs, v, `${path}.${k}`, undefined, seen))
      }
    }
    return out
  }
  return []
}

const theaterRepCache = new WeakMap<object, SchemaRepresentation.Document>()
const theaterRepOf = (t: Pick<Theater, "schema">): SchemaRepresentation.Document => {
  const raw = t.schema ?? DEFAULT_THEATER_SCHEMA
  let doc = theaterRepCache.get(raw)
  if (!doc) {
    doc = SchemaRepresentation.toRepresentation(compileJsonSchema(raw).ast)
    theaterRepCache.set(raw, doc)
  }
  return doc
}

function expandConst(value: ConstValue, names: Names): ConstValue {
  if (typeof value === "string") return expand(value, names)
  if (Array.isArray(value)) return value.map((v) => expandConst(v, names))
  if (typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandConst(v, names)]))
  return value
}

export function viewBindings({
  view,
  node,
  theaters,
  compiledState,
  names = {},
  context,
}: {
  view: CompiledView
  node: { id: number; media?: NodeMedia; state?: unknown; theater?: Readonly<Scope> }
  theaters?: readonly Pick<Theater, "id" | "schema">[]
  compiledState?: CompiledState
  names?: Names | undefined
  context?: { state?: Schema.Json; derived?: Readonly<Record<string, Schema.Json>> }
}) {
  const allTheater = node.theater ?? {}
  const consumed = view.consumes ?? []
  const scope: Scope = {}
  let aliases: Record<string, string> = {}
  let primaryTheater: Pick<Theater, "id" | "schema"> | undefined
  let primaryValue: unknown
  if (consumed.length === 1) {
    const primaryId = consumed[0]
    primaryTheater = theaters?.find((t) => t.id === primaryId)
    primaryValue = allTheater[primaryId]
    if (primaryValue && typeof primaryValue === "object" && !Array.isArray(primaryValue)) {
      const record = primaryValue as Scope
      Object.assign(scope, record)
      aliases = Object.fromEntries(
        Object.keys(record)
          .filter((k) => !VIEW_ROOTS.has(k))
          .map((k) => [k, "value." + k]),
      )
    }
    scope.value = primaryValue
  }
  scope.names = names
  const hits = node.media?.viewMedia?.filter((m) => m.viewId === view.id) ?? []
  scope.media = Object.fromEntries(hits.map((m) => [m.id, m]))
  scope.state = context?.state ?? node.state
  scope.consts = expandConst(view.consts ?? {}, names)
  scope.meta = compiledState && scope.state !== undefined ? fieldMeta(compiledState, scope.state) : undefined
  scope.derived = context?.derived
  scope.theater = allTheater

  let refs: { catalog: string; item: string; path: string }[] | undefined
  const collectRefs = () => {
    const out: { catalog: string; item: string; path: string }[] = []
    if (primaryTheater) {
      const doc = theaterRepOf(primaryTheater)
      out.push(...schemaImages(doc.representation, doc.references, primaryValue, "value"))
    }
    if (compiledState && scope.state !== undefined) {
      const doc = compiledState.representation
      out.push(...schemaImages(doc.representation, doc.references, scope.state, "state"))
    }
    for (const t of theaters ?? []) {
      if (Object.hasOwn(allTheater, t.id)) {
        const doc = theaterRepOf(t)
        out.push(...schemaImages(doc.representation, doc.references, allTheater[t.id], `theater.${t.id}`))
      }
    }
    return out
  }

  function image(binding: string, locals: Record<string, string>): MediaVariantTarget | undefined {
    if (binding.includes(":")) {
      const [catalog, path] = binding.split(":")
      const key = canonicalPath(path, locals)
      const ref = (refs ??= collectRefs()).find((r) => r.path === key && r.catalog === catalog)
      if (ref) return { kind: "illustration", nodeId: node.id, catalog, item: ref.item }
    } else {
      const [source, slot] = binding.split(".")
      const hit = (source === "portraits" ? node.media?.portraits : hits)?.find((m) => m.id === slot)
      if (hit)
        return source === "portraits"
          ? { kind: "portrait", slot, catalog: hit.catalog, item: hit.item }
          : { kind: "view", viewId: view.id, slot, catalog: hit.catalog, item: hit.item }
    }
  }
  return { scope, aliases, image }
}

export const canonicalPath = (path: string, aliases: Record<string, string>) => {
  const [root, ...keys] = path.split(".")
  return [Object.hasOwn(aliases, root) ? aliases[root] : root, ...keys].join(".")
}

export function contentDirective(a: Record<string, string>) {
  if ("data-text" in a) return "text"
  if ("data-media" in a) return "media"
  if ("data-each" in a) return "each"
  return "children"
}

export const rowScope = (scope: Scope, alias: string, item: unknown, index: number) =>
  Object.create(null, {
    ...Object.getOwnPropertyDescriptors(scope),
    ...Object.getOwnPropertyDescriptors({ [alias]: item, [alias + ".$num"]: index + 1 }),
  }) as Scope

export const rowAliases = (aliases: Record<string, string>, alias: string, path: string, index: number) => ({
  ...aliases,
  [alias]: canonicalPath(path, aliases) + "." + index,
})

export const visibleElement = (a: Record<string, string>, scope: Scope) =>
  (!a["data-if"] || truth(readPath(scope, a["data-if"]))) &&
  (!a["data-unless"] || !truth(readPath(scope, a["data-unless"])))

export const hiddenFromName = (a: Record<string, string>) => "hidden" in a || a["aria-hidden"] === "true"
type Element = Exclude<TemplateNode, string>

export function accessibleName(n: Element, scope: Scope): string {
  const content = (e: Element, scope: Scope): string => {
    const label = e.attrs["aria-label"]?.trim()
    if (label) return label
    const a = e.attrs
    if ("data-text" in a) {
      const v = readPath(scope, a["data-text"])
      return ["string", "boolean", "number"].includes(typeof v) ? String(v) : ""
    }
    if ("data-each" in a) {
      const items = readPath(scope, a["data-each"])
      return Array.isArray(items)
        ? items.map((item, i) => children(e.children, rowScope(scope, a["data-as"], item, i))).join(" ")
        : ""
    }
    return children(e.children, scope)
  }
  const children = (nodes: TemplateNode[], scope: Scope): string =>
    nodes
      .map((c) =>
        typeof c === "string" ? c : hiddenFromName(c.attrs) || !visibleElement(c.attrs, scope) ? "" : content(c, scope),
      )
      .join("")
  return content(n, scope).trim()
}

export function displayedImages(tree: TemplateNode[], bindings: ReturnType<typeof viewBindings>) {
  const hits: MediaVariantTarget[] = []
  function visit(nodes: TemplateNode[], scope: Scope, aliases: Record<string, string>) {
    for (const n of nodes) {
      if (typeof n === "string" || !visibleElement(n.attrs, scope)) continue
      const a = n.attrs
      const directive = contentDirective(a)
      if (directive === "text") continue
      if (directive === "media") {
        const hit = bindings.image(a["data-media"], aliases)
        if (hit) hits.push(hit)
      } else if (directive === "each") {
        const items = readPath(scope, a["data-each"])
        const key = a["data-as"]
        if (Array.isArray(items))
          items.forEach((item, i) =>
            visit(n.children, rowScope(scope, key, item, i), rowAliases(aliases, key, a["data-each"], i)),
          )
      } else visit(n.children, scope, aliases)
    }
  }
  visit(tree, bindings.scope, bindings.aliases)
  return hits
}
