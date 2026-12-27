// The catalog's operations as a model reads them before its first call: each input and output as a TypeScript type, the
// tavern's own nouns (Card, Cond, Patch, ...) written by name and declared once however many operations take them, and,
// asked for, their JSON Schemas with those nouns as shared `$defs`. Naming is structural: a type that renders exactly
// as a noun is written as that noun, so naming never changes what a type admits. Browser-safe.
import { Schema, SchemaAST, type SchemaIssue, SchemaRepresentation } from "effect"
import { Card, LoreEntry } from "../card.ts"
import { OffstageWire } from "../capabilities/compile-prompt.ts"
import { EstablishedScene } from "../capabilities/record.ts"
import { StoryRows } from "../capabilities/narrate-request.ts"
import { OffstageContext } from "../capabilities/prompt.ts"
import { NoteJson, TranscriptTurn } from "../capabilities/transcript.ts"
import { Cond } from "../cond.ts"
import { Fragment, Hat, HatEntry } from "../fragment.ts"
import { ViewSpec } from "../frontend/schema.ts"
import { Layer } from "../layer.ts"
import { PromptRef, TextAttachment, TurnInput } from "../prompt-input.ts"
import { PipelinePolicy } from "../plan.ts"
import { Entry as LexiconEntry } from "../polish.ts"
import { JsonPatchOp, StateSpec } from "../state.ts"
import { RolesInput } from "../story-agents.ts"
import { StorybookSpec } from "../storybook.ts"
import { Catalog, Theater } from "../theater.ts"

type Rep = SchemaRepresentation.Representation
type Refs = SchemaRepresentation.References

/** The nouns a declaration writes by name, in the glossary's words. */
const NOUNS: readonly (readonly [string, Schema.Top, "document" | "term"])[] = [
  ["Card", Card, "document"],
  ["Cond", Cond, "term"],
  ["Fragment", Fragment, "document"],
  ["LoreEntry", LoreEntry, "document"],
  ["Patch", JsonPatchOp, "term"],
  ["StateSpec", StateSpec, "document"],
  ["Roles", RolesInput, "document"],
  ["Storybook", StorybookSpec, "document"],
  ["Pipeline", PipelinePolicy, "term"],
  ["Theater", Theater, "document"],
  ["MediaCatalog", Catalog, "document"],
  ["ViewSpec", ViewSpec, "document"],
  ["LexiconEntry", LexiconEntry, "document"],
  ["Pack", Layer, "document"],
  ["Rows", StoryRows, "document"],
  ["Hat", Hat, "document"],
  ["HatEntry", HatEntry, "document"],
  ["TextAttachment", TextAttachment, "term"],
  ["PromptRef", PromptRef, "term"],
  ["TurnInput", TurnInput, "term"],
  ["Turn", TranscriptTurn, "term"],
  ["Note", NoteJson, "term"],
  ["Scene", EstablishedScene, "term"],
  ["OffstageWire", OffstageWire, "term"],
  ["OffstageContext", OffstageContext, "term"],
]

export const nounNames = NOUNS.map(([name]) => name)
const documents = new Set(NOUNS.filter(([, , kind]) => kind === "document").map(([name]) => name))

// An optional key or an annotation copies the AST node but keeps its fields or alternatives.
const nounKey = (ast: SchemaAST.AST) =>
  ast._tag === "Objects" ? ast.propertySignatures : ast._tag === "Union" ? ast.types : ast
const byNode = new Map(NOUNS.map(([name, schema]) => [nounKey(schema.ast), name]))

/** Name only types the failing input actually reached, so a caller can look them up directly. */
export const inspectHint = (issue: SchemaIssue.Issue): string => {
  const names = new Set<string>()
  const add = (ast: SchemaAST.AST) => {
    const name = byNode.get(nounKey(ast))
    if (name) names.add(name)
  }
  const visit = (e: SchemaIssue.Issue) => {
    if ("ast" in e) add(e.ast)
    // A missing field has no AST of its own. Its enclosing struct knows the expected type.
    if (e._tag === "Composite" && e.ast._tag === "Objects")
      for (const child of e.issues)
        if (child._tag === "Pointer" && child.issue._tag === "MissingKey") {
          const field = e.ast.propertySignatures.find((p) => p.name === child.path[0])
          if (field) add(field.type)
        }
    if ("issue" in e) visit(e.issue)
    if ("issues" in e) e.issues.forEach(visit)
  }
  visit(issue)
  return names.size ? `\nSee catalog.inspect({ names: ${JSON.stringify([...names])} }).` : ""
}

/** Schemas, encoded side, in one representation document: shared references, the nouns' roots after the schemas'. */
const documentOf = (schemas: readonly Schema.Top[]) => {
  const all = [...schemas, ...NOUNS.map(([, s]) => s)].map((s) => SchemaAST.toEncoded(s.ast))
  const doc = SchemaRepresentation.toRepresentations(all as [SchemaAST.AST, ...SchemaAST.AST[]])
  return { doc, roots: doc.representations.slice(0, schemas.length), nouns: doc.representations.slice(schemas.length) }
}

/** A representation's shape as a string: equal strings, equal types. A reference is its name (one document shares
 *  them), so a recursive type has a finite shape. */
const shapes = () => {
  const memo = new WeakMap<object, string>()
  const shape = (rep: Rep): string => {
    const hit = memo.get(rep)
    if (hit !== undefined) return hit
    const s = ((): string => {
      switch (rep._tag) {
        case "Reference":
          return `&${rep.$ref}`
        case "Suspend":
          return shape(rep.thunk)
        case "Objects":
          return `{${rep.propertySignatures.map((p) => `${String(p.name)}${p.isOptional ? "?" : ""}:${shape(p.type)}`).join(";")}|${rep.indexSignatures.map((i) => `${shape(i.parameter)}:${shape(i.type)}`).join(";")}}`
        case "Union":
          return `(${rep.types.map(shape).join("|")})`
        case "Arrays":
          return `[${rep.elements.map((e) => shape(e.type) + (e.isOptional ? "?" : "")).join(",")};${rep.rest.map(shape).join(",")}]`
        case "Literal":
          return JSON.stringify(rep.literal)
        case "Enum":
          return JSON.stringify(rep.enums)
        default:
          return rep._tag
      }
    })()
    memo.set(rep, s)
    return s
  }
  return shape
}

/** Through suspensions and references to what a representation is. */
const deref = (rep: Rep, refs: Refs): Rep => {
  const seen = new Set<string>()
  for (;;) {
    if (rep._tag === "Suspend") rep = rep.thunk
    else if (rep._tag === "Reference" && !seen.has(rep.$ref) && refs[rep.$ref]) {
      seen.add(rep.$ref)
      rep = refs[rep.$ref]!
    } else return rep
  }
}

/** A representation's description: its own, or (as Effect keeps one annotated after a check) its last check's. */
const noteOf = (rep: Rep | SchemaRepresentation.PropertySignature): string | undefined => {
  const checks = "checks" in rep ? rep.checks : []
  const note = checks.length ? checks[checks.length - 1].annotations?.description : undefined
  const own = note ?? ("annotations" in rep ? rep.annotations?.description : undefined)
  return typeof own === "string" ? own.replace(/\s*\n\s*/g, " ") : undefined
}

const KEY = /^[A-Za-z_$][\w$]*$/
const ONE_LINE = 100

/** Inputs and outputs of operations, each as TypeScript, and the nouns they use declared once. */
export const declare = (
  ops: readonly { readonly input: Schema.Top; readonly output: Schema.Top }[],
  requested: readonly string[] = [],
) => {
  const { doc, roots, nouns } = documentOf(ops.flatMap((op) => [op.input, op.output]))
  const refs = doc.references
  const shape = shapes()
  const nounOf = new Map<string, string>()
  NOUNS.forEach(([name], i) => {
    const s = shape(deref(nouns[i], refs))
    if (!nounOf.has(s)) nounOf.set(s, name)
  })
  const named = (rep: Rep) => nounOf.get(shape(deref(rep, refs)))
  const used = new Map<string, Rep>()
  const ts = (rep: Rep, depth: number, self?: string): string => {
    const name = named(rep)
    if (name !== undefined && name !== self) {
      if (!used.has(name)) used.set(name, rep)
      return name
    }
    rep = deref(rep, refs)
    switch (rep._tag) {
      case "Reference":
        // a recursion no noun names: declared under the document's own name for it
        if (!used.has(rep.$ref)) used.set(rep.$ref, refs[rep.$ref])
        return rep.$ref
      case "String":
      case "Number":
      case "Boolean":
      case "Null":
      case "Undefined":
      case "Never":
        return rep._tag.toLowerCase()
      case "Literal":
        return JSON.stringify(rep.literal)
      case "Enum":
        return rep.enums.map(([, v]) => JSON.stringify(v)).join(" | ") || "never"
      case "Union":
        return rep.types.map((t) => ts(t, depth)).join(" | ") || "never"
      case "Arrays": {
        if (rep.rest.length === 0)
          return `[${rep.elements.map((e) => ts(e.type, depth) + (e.isOptional ? "?" : "")).join(", ")}]`
        const [rest] = rep.rest
        const item = ts(rest, depth)
        const union = !named(rest) && ["Union", "Enum"].includes(deref(rest, refs)._tag) && item.includes(" | ")
        return union ? `(${item})[]` : `${item}[]`
      }
      case "Objects": {
        if (!rep.propertySignatures.length && rep.indexSignatures.length === 1) {
          const [index] = rep.indexSignatures
          return `Record<${ts(index.parameter, depth)}, ${ts(index.type, depth)}>`
        }
        const lines = rep.propertySignatures.map((p) => {
          const key = String(p.name)
          // the property's own note, else its type's, unless the type is a noun written by name
          const note = noteOf(p) ?? (named(p.type) ? undefined : noteOf(deref(p.type, refs)))
          return {
            text: `${KEY.test(key) ? key : JSON.stringify(key)}${p.isOptional ? "?" : ""}: ${ts(p.type, depth + 1)};`,
            note,
          }
        })
        for (const i of rep.indexSignatures)
          lines.push({ text: `[key: ${ts(i.parameter, depth + 1)}]: ${ts(i.type, depth + 1)};`, note: undefined })
        if (!lines.length) return "{}"
        const flat = `{ ${lines
          .map((l) => l.text)
          .join(" ")
          .slice(0, -1)} }`
        if (lines.every((l) => !l.note && !l.text.includes("\n")) && flat.length <= ONE_LINE) return flat
        const pad = "  ".repeat(depth + 1)
        const body = lines.map((l) => `${pad}${l.text}${l.note ? ` // ${l.note}` : ""}`)
        return `{\n${body.join("\n")}\n${"  ".repeat(depth)}}`
      }
      default:
        return "unknown"
    }
  }
  // Expand explicitly requested nouns first, including every document they depend on.
  for (const name of requested) used.set(name, nouns[nounNames.indexOf(name)])
  const types = new Map<string, string>()
  for (const [name, rep] of used) types.set(name, ts(rep, 0, name))
  const signatures = ops.map((_, i) => ({ input: ts(roots[2 * i], 0), output: ts(roots[2 * i + 1], 0) }))
  // A signature needs its terms, but can leave authored documents for a separate read.
  const pending: string[] = []
  for (const [name, rep] of used) {
    if (types.has(name)) continue
    if (documents.has(name)) pending.push(name)
    else types.set(name, ts(rep, 0, name))
  }
  return {
    signatures,
    types: Array.from(types, ([name, body]) => `type ${name} = ${body}`).join("\n"),
    documents: pending,
  }
}

type Json = Schema.Json
type JsonObject = { readonly [k: string]: Json }

const canonical = (v: Json): string =>
  v === null || typeof v !== "object"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? `[${v.map(canonical).join(",")}]`
      : `{${Object.keys(v)
          .sort()
          .map((k) => `${JSON.stringify(k)}:${canonical((v as JsonObject)[k])}`)
          .join(",")}}`

/** Inputs and outputs of operations as JSON Schema (2020-12), the nouns and recursive types they use under one `$defs`
 *  their `$ref`s point into. */
export const jsonSchemas = (
  ops: readonly { readonly input: Schema.Top; readonly output: Schema.Top }[],
  requested: readonly string[] = [],
): {
  readonly schemas: readonly { readonly input: Json; readonly output: Json }[]
  readonly $defs: JsonObject
} => {
  const { doc } = documentOf(ops.flatMap((op) => [op.input, op.output]))
  const out = SchemaRepresentation.toJsonSchemaMultiDocument(doc)
  const all = out.schemas as unknown as readonly Json[]
  const defs = out.definitions as unknown as JsonObject
  const count = ops.length * 2
  const nounOf = new Map<string, string>()
  NOUNS.forEach(([name], i) => {
    const s = canonical(all[count + i])
    if (!nounOf.has(s)) nounOf.set(s, name)
  })
  // a noun that is only a reference to a definition (a recursive one) is that definition, under the noun's name
  const renamed = new Map<string, string>()
  for (const [s, name] of nounOf) {
    const ref = /^\{"\$ref":"#\/\$defs\/([^"]+)"\}$/.exec(s)?.[1]
    if (ref !== undefined && Object.hasOwn(defs, ref) && !renamed.has(ref)) renamed.set(ref, name)
  }
  const used = new Map<string, Json>()
  const walk = (v: Json, self?: string): Json => {
    if (v === null || typeof v !== "object") return v
    if (Array.isArray(v)) return v.map((x) => walk(x))
    const name = nounOf.get(canonical(v))
    if (name !== undefined && name !== self) {
      if (!used.has(name)) used.set(name, v)
      return { $ref: `#/$defs/${name}` }
    }
    const ref = (v as JsonObject)["$ref"]
    const to = typeof ref === "string" ? renamed.get(ref.slice("#/$defs/".length)) : undefined
    if (to !== undefined) return { ...(v as JsonObject), $ref: `#/$defs/${to}` }
    return Object.fromEntries(Object.entries(v as JsonObject).map(([k, x]) => [k, walk(x)]))
  }
  for (const name of requested) walk(all[count + nounNames.indexOf(name)])
  const schemas = ops.map((_, i) => ({ input: walk(all[2 * i]), output: walk(all[2 * i + 1]) }))
  const $defs: Record<string, Json> = {}
  const aliases = new Set(renamed.values())
  for (const [name, def] of Object.entries(defs)) $defs[renamed.get(name) ?? name] = walk(def)
  for (const [name, v] of used) if (!aliases.has(name)) $defs[name] = walk(v, name)
  return { schemas, $defs }
}

/** Tools describe a document by name. Only follow references still reachable from the input, once each. */
export const wireInput = (input: Schema.Top): JsonObject => {
  const { schemas, $defs } = jsonSchemas([{ input, output: Schema.Unknown }])
  const kept: Record<string, Json> = {}
  const compact = (value: Json): Json => {
    if (value === null || typeof value !== "object") return value
    if (Array.isArray(value)) return value.map(compact)
    const ref = (value as JsonObject)["$ref"]
    if (typeof ref === "string" && ref.startsWith("#/$defs/")) {
      const name = ref.slice(8)
      if (documents.has(name)) return { type: "object", description: `A ${name}; catalog_inspect declares it.` }
      if (!Object.hasOwn(kept, name)) {
        kept[name] = $defs[name]
        kept[name] = compact(kept[name])
      }
    }
    const out: Record<string, Json> = {}
    for (const [key, v] of Object.entries(value as JsonObject)) {
      if (key === "additionalProperties" && v === true) continue
      if (key === "minimum" && v === Number.MIN_SAFE_INTEGER) continue
      if (key === "maximum" && v === Number.MAX_SAFE_INTEGER) continue
      if (key === "pattern" && v === "^\\S[\\s\\S]*\\S$|^\\S$|^$") continue
      out[key] = compact(v)
    }
    return out
  }
  const root = compact(schemas[0].input) as JsonObject
  return Object.keys(kept).length ? { ...root, $defs: kept } : root
}
