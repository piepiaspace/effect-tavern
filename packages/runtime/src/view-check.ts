import { SchemaRepresentation } from "effect"
import type { Card } from "./card.ts"
import {
  classify,
  compileJsonSchema,
  compileState,
  deref,
  mergeAnnotations,
  pointerToTokens,
  readAnnotations,
  repAnnotations,
  type CompiledState,
} from "./state.ts"
import { DEFAULT_THEATER_SCHEMA, type Theater } from "./theater.ts"
import { VIEW_ROOTS } from "./view-bindings.ts"
import { residency, type ConstValue, type TemplateNode, type ViewShell } from "./view-shell.ts"
import { isViewPath, pathDirective, type InspectedView, type Place, type ViewProblem } from "./view-template.ts"

type Ty =
  | { t: "scalar"; of: "number" | "string" | "boolean"; what: string; catalog?: string }
  | { t: "record"; keys: Map<string, Ty>; what: string; index?: Ty; open?: (key: string) => Opened }
  | { t: "array"; item: Ty; what: string }
  | { t: "any"; foreign?: string }
  | { t: "absent"; message: string; hint?: string }

type Opened = { problem: ViewProblem; ty?: Ty }
type Resolved = { ty?: Ty; problems: ViewProblem[] }

const number = (what: string): Ty => ({ t: "scalar", of: "number", what })

const describe = (ty: Ty) =>
  ty.t === "record"
    ? `${ty.what} with ${ty.keys.size ? `keys ${[...ty.keys.keys()].join(", ")}` : "no keys"}`
    : ty.t === "scalar" || ty.t === "array"
      ? ty.what
      : "unknown"

/** Translates any Effect SchemaRepresentation into a static view Ty, preserving `x-catalog` image provenance. */
const repToTy = (
  raw: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
  inheritedCatalog?: string,
  seen = new Set<string>(),
): Ty => {
  if (raw._tag === "Reference") {
    if (seen.has(raw.$ref)) return { t: "any" }
    const target = refs[raw.$ref]
    if (!target) return { t: "any" }
    const next = new Set(seen)
    next.add(raw.$ref)
    return repToTy(target, refs, inheritedCatalog, next)
  }
  const rep = deref(raw, refs)
  const ann = readAnnotations(repAnnotations(rep))
  const catalog = inheritedCatalog ?? ann.catalog
  const info = classify(rep, refs)
  if (info.kind === "integer" || info.kind === "number")
    return { t: "scalar", of: "number", what: info.kind === "integer" ? "an integer" : "a number" }
  if (info.kind === "boolean") return { t: "scalar", of: "boolean", what: "a boolean" }
  if (info.kind === "string" || info.kind === "enum")
    return {
      t: "scalar",
      of: "string",
      what: info.kind === "enum" ? "an enum" : "a string",
      ...(catalog && { catalog }),
    }
  if (rep._tag === "Arrays") {
    const elRep = rep.rest[0] ?? rep.elements[0]?.type
    return { t: "array", what: "an array", item: elRep ? repToTy(elRep, refs, undefined, seen) : { t: "any" } }
  }
  if (rep._tag === "Objects") {
    const keys = new Map<string, Ty>()
    for (const prop of rep.propertySignatures) {
      const propAnn = mergeAnnotations(
        readAnnotations(prop.annotations),
        readAnnotations(repAnnotations(deref(prop.type, refs))),
      )
      keys.set(String(prop.name), repToTy(prop.type, refs, propAnn.catalog, seen))
    }
    const liveIdx = rep.indexSignatures.find((idx) => deref(idx.type, refs)._tag !== "Never")
    const index = liveIdx ? repToTy(liveIdx.type, refs, undefined, seen) : undefined
    return { t: "record", what: "an object", keys, ...(index && { index }) }
  }
  return { t: "any" }
}

const theaterTy = (t: Pick<Theater, "schema">): Ty => {
  try {
    const doc = SchemaRepresentation.toRepresentation(compileJsonSchema(t.schema ?? DEFAULT_THEATER_SCHEMA).ast)
    return repToTy(doc.representation, doc.references)
  } catch {
    return { t: "any" }
  }
}

const distance = (a: string, b: string) => {
  const x = Array.from(a)
  const y = Array.from(b)
  const d = Array.from({ length: x.length + 1 }, (_, i) => Array.from({ length: y.length + 1 }, (_, j) => i || j))
  for (let i = 1; i <= x.length; i++)
    for (let j = 1; j <= y.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1))
      if (i > 1 && j > 1 && x[i - 1] === y[j - 2] && x[i - 2] === y[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
    }
  return d[x.length][y.length]
}

export const closest = (name: string, candidates: Iterable<string>) => {
  let best: string | undefined
  let d = Math.max(1, Math.floor(Array.from(name).length / 3))
  for (const c of candidates) {
    const e = distance(name.toLowerCase(), c.toLowerCase())
    if (e <= d && c !== name) [best, d] = [c, e - 0.5]
  }
  return best
}

const didYouMean = (right: string | undefined, prefix: string) => (right ? `: did you mean ${prefix}${right}?` : "")

type Step = { ty: Ty; problem?: undefined } | { ty?: undefined; problem: ViewProblem }

const step = (ty: Ty, k: string, at: string): Step => {
  if (ty.t === "any") return { ty }
  if (ty.t === "absent") return { problem: { level: "error", message: ty.message, hint: ty.hint } }
  if (ty.t === "record") {
    const next = ty.keys.get(k)
    if (next) return { ty: next }
    if (ty.index) return { ty: ty.index }
    const near = didYouMean(closest(k, ty.keys.keys()), at + ".")
    return {
      problem: {
        level: "error",
        message: `${k} is not ${at === "state" ? "a key of card.state" : at === "media" ? "a media slot of this view" : `a key of ${at}, ${describe(ty)}`}${near}`,
        ...(at === "media" && { hint: "declare the slot in the view's media" }),
      },
    }
  }
  if (ty.t === "array") {
    if (/^\d+$/.test(k)) return { ty: ty.item }
    if (k === "length") return { ty: number("a count") }
    return {
      problem: {
        level: "error",
        message: `${at} is ${ty.what}: it has no key ${k}`,
        hint: `iterate it with data-each and data-as, or name an item by number (${at}.0)`,
      },
    }
  }
  const hint =
    at.startsWith("meta.") && at.endsWith(".band") && k === "label"
      ? "read " + at + "Label for the band label"
      : undefined
  return { problem: { level: "error", message: `${at} is ${ty.what}: it has no key ${k}`, ...(hint && { hint }) } }
}

export interface ViewBindingCheck {
  problems: ViewProblem[]
  imageCatalogs: Set<string>
}

function literalTy(value: ConstValue, path: string, problems: ViewProblem[]): Ty {
  if (Array.isArray(value)) {
    const items = value.map((v, i) => literalTy(v, path + "." + i, problems))
    const signature = (ty: Ty): unknown =>
      ty.t === "record"
        ? [...ty.keys].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, signature(v)])
        : ty.t === "array"
          ? { array: signature(ty.item) }
          : ty.t === "scalar"
            ? ty.of
            : ty.t
    if (new Set(items.map((t) => JSON.stringify(signature(t)))).size > 1)
      problems.push({ level: "error", message: path + " must have uniform array items and the same row keys" })
    return { t: "array", what: path, item: items[0] ?? { t: "any" } }
  }
  if (typeof value === "object")
    return {
      t: "record",
      what: path,
      keys: new Map(Object.entries(value).map(([k, v]) => [k, literalTy(v, path + "." + k, problems)])),
    }
  return {
    t: "scalar",
    of: typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "string",
    what: path,
  }
}

export function checkViewBindings(
  inspected: Pick<InspectedView, "tree" | "places">,
  view: ViewShell,
  card: Pick<Card, "state" | "logic" | "names" | "theaters" | "media" | "catalogs">,
  compiledState?: CompiledState,
  derivedKeys?: ReadonlySet<string>,
): ViewBindingCheck {
  const problems: ViewProblem[] = []
  const imageCatalogs = new Set<string>()
  const theaters = card.theaters ?? []
  const consumed = view.consumes ?? []
  const latest = residency(view) === "latest"
  const compiled = compiledState ?? compileState(card.state)

  const roots = new Map<string, Ty>()
  const primary = consumed.length === 1 ? theaters.find((t) => t.id === consumed[0]) : undefined
  const primaryTy: Ty | undefined = consumed.length !== 1 ? undefined : primary ? theaterTy(primary) : { t: "any" }
  if (primaryTy?.t === "record") for (const [k, ty] of primaryTy.keys) if (!VIEW_ROOTS.has(k)) roots.set(k, ty)
  roots.set(
    "value",
    primaryTy ?? {
      t: "absent",
      message: `value is bound only in a view that consumes exactly one theater (this one consumes ${consumed.length})`,
      hint: consumed.length ? "read each one as theater.<id>" : "add consumes: [<theater>], or read state",
    },
  )

  const names = ["user", "char", ...Object.keys(card.names ?? {}).filter((k) => k !== "user" && k !== "char")]
  roots.set("names", {
    t: "record",
    what: "the names",
    keys: new Map(names.map((k) => [k, { t: "scalar", of: "string", what: "a name" }])),
    open: (key) => ({
      problem: {
        level: "warn",
        message: `${key} is not one of the card's names (${names.join(", ")}): a writing pack may supply it, but the card cannot rely on it${didYouMean(closest(key, names), "names.")}`,
        hint: "add it to the card's names",
      },
      ty: { t: "scalar", of: "string", what: "a name" },
    }),
  })

  const hit: Ty = {
    t: "record",
    what: "a view image",
    keys: new Map(["viewId", "id", "catalog", "item"].map((k) => [k, { t: "scalar", of: "string", what: "an id" }])),
  }
  roots.set("media", {
    t: "record",
    what: "the view's media slots",
    keys: new Map((view.media ?? []).map((s) => [s.id, hit])),
  })

  roots.set(
    "consts",
    view.consts
      ? literalTy(view.consts, "consts", problems)
      : { t: "absent", message: "this view declares no consts", hint: "declare consts on this view" },
  )

  const fields = compiled.listFields()
  roots.set("meta", {
    t: "record",
    what: "field metadata",
    keys: new Map(
      fields.flatMap((f) => {
        const keys = new Map<string, Ty>([["label", { t: "scalar", of: "string", what: "the field label" }]])
        if (f.min !== undefined) keys.set("min", number("min"))
        if (f.max !== undefined) keys.set("max", number("max"))
        if (f.min !== undefined && f.max !== undefined) keys.set("ratio", number("ratio"))
        if (f.annotations.bands) {
          keys.set("band", { t: "scalar", of: "string", what: "band" })
          keys.set("bandLabel", { t: "scalar", of: "string", what: "bandLabel" })
        }
        const entry: Ty = { t: "record", keys, what: "metadata declared for " + f.pointer }
        const dotKey = f.pointer.replace(/^\//, "").replaceAll("/", ".")
        return [[f.pointer, entry] as const, [dotKey, entry] as const]
      }),
    ),
  })

  roots.set("state", repToTy(compiled.representation.representation, compiled.representation.references))

  roots.set(
    "derived",
    latest
      ? derivedKeys
        ? {
            t: "record",
            what: "derived values",
            keys: new Map([...derivedKeys].map((k) => [k, { t: "any" }])),
          }
        : { t: "record", what: "derived values", keys: new Map(), index: { t: "any" } }
      : { t: "absent", message: "derived values require residency: latest", hint: "read derived on a latest view" },
  )

  const theaterIds = theaters.map((t) => t.id)
  roots.set("theater", {
    t: "record",
    what: "the theater",
    keys: new Map(theaters.map((t) => [t.id, theaterTy(t)])),
    open: (key) => ({
      problem: {
        level: "warn",
        message: `${key} is not a theater of this card: a player's writing pack may supply it, but the card cannot rely on it being there${didYouMean(closest(key, theaterIds), "theater.")}`,
        hint: "declare it in the card's theaters",
      },
      ty: { t: "any", foreign: `theater.${key}` },
    }),
  })

  const unknownRoot = (root: string, path: string, locals: ReadonlyMap<string, Ty>): ViewProblem => {
    const inState = compiled.resolvePointer(root)
    const inTheater = theaters.find((t) => t.id === root)
    const suggestion = inState
      ? `state.${path}`
      : inTheater
        ? `theater.${path}`
        : names.includes(root)
          ? `names.${path}`
          : (() => {
              const c = closest(root, [...roots.keys(), ...[...locals.keys()].filter((k) => !k.includes("."))])
              return c && [c, ...path.split(".").slice(1)].join(".")
            })()
    return {
      level: "error",
      message: `${root} is not something this view can read${suggestion ? `: did you mean ${suggestion}?` : ""}`,
      hint: `a path starts with state., meta., consts., ${latest ? "derived., " : ""}theater., names., media.${primaryTy ? ", value." : ""} or a data-as row name`,
    }
  }

  const resolve = (path: string, locals: ReadonlyMap<string, Ty>): Resolved => {
    const whole = locals.get(path)
    if (whole) return { ty: whole, problems: [] }
    const [root, ...keys] = pointerToTokens(path)
    if (!root) return { problems: [] }
    let ty = locals.get(root) ?? roots.get(root)
    if (!ty) return { problems: [unknownRoot(root, path, locals)] }
    const problems: ViewProblem[] = []
    let at = root
    for (const k of keys) {
      if (ty.t === "record" && !ty.keys.has(k) && !ty.index && ty.open) {
        const opened = ty.open(k)
        problems.push(opened.problem)
        if (!opened.ty) return { problems }
        ty = opened.ty
        at += "." + k
        continue
      }
      const next = step(ty, k, at)
      if (next.problem) return { problems: [...problems, next.problem] }
      ty = next.ty
      at += "." + k
    }
    if (ty.t === "absent") return { problems: [...problems, { level: "error", message: ty.message, hint: ty.hint }] }
    return { ty, problems }
  }

  const needs = (attr: string): "scalar" | "array" | "number" | "any" =>
    attr === "data-text" || attr === "data-fill" || attr.startsWith("data-attr-")
      ? "scalar"
      : attr === "data-each"
        ? "array"
        : attr.startsWith("data-var-")
          ? "number"
          : "any"

  const typeProblem = (attr: string, path: string, ty: Ty): ViewProblem | undefined => {
    const need = needs(attr)
    if (need === "any" || ty.t === "any" || ty.t === "absent") return
    if (need === "scalar" && ty.t !== "scalar")
      return {
        level: "error",
        message: `${path} is ${describe(ty)}, which ${attr} cannot ${attr === "data-fill" ? "put in the composer" : "show"}`,
        hint: ty.t === "array" ? "iterate it with data-each and data-as" : "name one of its keys",
      }
    if (need === "array" && ty.t !== "array")
      return {
        level: "error",
        message: `${path} is ${describe(ty)}, not an array`,
        hint: "data-each iterates an array",
      }
    if (need === "number" && !(ty.t === "scalar" && ty.of === "number"))
      return {
        level: "error",
        message: `${path} is ${describe(ty)}, not a number, and data-var-* drops anything but a number`,
        hint: "bind a number/integer state path; to style by an enum or boolean, use data-attr-<name>",
      }
  }

  const visit = (nodes: TemplateNode[], locals: ReadonlyMap<string, Ty>) => {
    for (const n of nodes) {
      if (typeof n === "string") continue
      const place = inspected.places.get(n)
      const push = (p: ViewProblem, attr?: string) => {
        const where: Partial<Place> = (attr && place?.attrs[attr]) || place || {}
        const said = attr ? ` ${attr}="${n.attrs[attr]}"` : ""
        problems.push({
          ...p,
          block: "html",
          line: where.line,
          column: where.column,
          message: `<${n.tag}>${said}: ${p.message}`,
        })
      }
      const a = n.attrs
      let inner = locals
      for (const [attr, path] of Object.entries(a)) {
        if (!pathDirective(attr) || !isViewPath(path)) continue
        const r = resolve(path, locals)
        for (const p of r.problems) push(p, attr)
        const wrong = r.ty && typeProblem(attr, path, r.ty)
        if (wrong) push(wrong, attr)
        if (attr === "data-each" && a["data-as"]) {
          const alias = a["data-as"]
          if (alias.includes("."))
            push(
              {
                level: "error",
                message: "a row name has no dots",
                hint: 'name the row with one word, such as data-as="row"',
              },
              "data-as",
            )
          const item: Ty = r.ty?.t === "array" ? r.ty.item : r.ty?.t === "any" ? r.ty : { t: "any" }
          inner = new Map(locals).set(alias, item).set(alias + ".$num", number("a row number"))
        }
      }
      const binding = a["data-media"]
      if (binding) {
        if (binding.includes(":")) {
          const [catalog, path] = binding.split(":")
          const r = resolve(path, locals)
          const found = card.catalogs?.find((c) => c.id === catalog)
          if (!found || found.kind === "audio")
            push(
              {
                level: "error",
                message: `${catalog} is not ${found ? "an image" : "a"} catalog of this card${
                  found
                    ? ""
                    : didYouMean(
                        closest(
                          catalog,
                          (card.catalogs ?? []).map((c) => c.id),
                        ),
                        "",
                      )
                }`,
              },
              "data-media",
            )
          else {
            for (const p of r.problems) push(p, "data-media")
            if (r.ty?.t === "any" && r.ty.foreign)
              push(
                {
                  level: "error",
                  message: `${r.ty.foreign} is not a theater of this card, so ${path === r.ty.foreign ? "it" : path} is never backed by catalog ${catalog}`,
                  hint: "declare the theater schema with x-catalog pointing to this catalog",
                },
                "data-media",
              )
            else if (r.ty && r.ty.t !== "any" && !(r.ty.t === "scalar" && r.ty.catalog === catalog))
              push(
                {
                  level: "error",
                  message: `${path} does not declare x-catalog: ${catalog}`,
                  hint: "annotate the string property with x-catalog in card.state or the theater schema",
                },
                "data-media",
              )
            else if (r.ty) imageCatalogs.add(catalog)
          }
        } else {
          const [source, slot] = binding.split(".")
          const slots = source === "media" ? view.media : card.media?.portraits
          const ids = (slots ?? []).map((s) => ("id" in s && s.id) || s.catalog)
          if (!ids.includes(slot))
            push(
              {
                level: "error",
                message: `${slot} is not ${source === "media" ? "a media slot of this view" : "a portrait slot of this card"}${didYouMean(closest(slot, ids), source + ".")}`,
                hint: source === "media" ? "declare it in the view's media" : "declare it in media.portraits",
              },
              "data-media",
            )
        }
      }
      visit(n.children, inner)
    }
  }
  visit(inspected.tree, new Map())
  return { problems, imageCatalogs }
}
