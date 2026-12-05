// Pure static validation for writing packs (`Layer`), mirroring `author.ts` `checkValue` for cards.
// `decodeLayer` and `resolveWithTrace` are fail-fast or silent-drop to protect live sessions; this collector reports
// every schema, palette, entry, product, name, and unfilled-hole diagnostic in one pass.
import { Schema, SchemaIssue } from "effect"
import { PackId } from "./ids.ts"
import { entryProblem, Layer, PALETTE_LIMIT, PALETTE_TAGS, type PaletteTag } from "./layer.ts"
import type { Diagnostic } from "./lint.ts"
import { checkContextPolicies } from "./lore.ts"
import { nameOk, unfilled } from "./names.ts"
import { isValidPattern } from "./polish.ts"
import { validate } from "./product.ts"
import { tokens } from "./tokens.ts"

export const RESERVED_PACK_IDS = new Set(["card", "local", "base", "harness"])

export interface PackCheckReport {
  id?: string
  name?: string
  diagnostics: Diagnostic[]
  holes: string[]
  counts: {
    entries: number
    enabledEntries: number
    products: number
    lexicon: number
    snippets: number
    format: number
  }
  tokens: number
}

const emptyReport = (diagnostics: Diagnostic[] = []): PackCheckReport => ({
  diagnostics,
  holes: [],
  counts: { entries: 0, enabledEntries: 0, products: 0, lexicon: 0, snippets: 0, format: 0 },
  tokens: 0,
})

const paletteSet = new Set<string>(PALETTE_TAGS)
const isPaletteTag = (v: unknown): v is PaletteTag => typeof v === "string" && paletteSet.has(v)

const issuePath = (path: readonly PropertyKey[] | undefined): string =>
  path?.length
    ? path.map((seg, i) => (typeof seg === "number" ? `[${seg}]` : i === 0 ? String(seg) : `.${String(seg)}`)).join("")
    : "$"

export const checkPackValue = (value: unknown, options: { fallbackId?: string } = {}): PackCheckReport => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return emptyReport([
      {
        rule: "schema",
        level: "error",
        path: "$",
        message: "expected a writing pack object",
      },
    ])
  }
  const raw = value as Record<string, unknown>
  const candidate = raw.id === undefined && options.fallbackId !== undefined ? { ...raw, id: options.fallbackId } : raw

  const diagnostics: Diagnostic[] = []

  // Validate pack id explicitly before Schema decode so reserved / slash errors get clear diagnostics.
  if (typeof candidate.id === "string") {
    if (RESERVED_PACK_IDS.has(candidate.id)) {
      diagnostics.push({
        rule: "pack-id",
        level: "error",
        path: "id",
        message: `${candidate.id}: a reserved id`,
      })
    } else if (candidate.id.includes("/")) {
      diagnostics.push({
        rule: "pack-id",
        level: "error",
        path: "id",
        message: `${candidate.id}: a pack id has no / (it prefixes the pack's entry ids)`,
      })
    } else if (!Schema.is(PackId)(candidate.id)) {
      diagnostics.push({
        rule: "pack-id",
        level: "error",
        path: "id",
        message: `${candidate.id}: invalid pack id`,
      })
    }
  }

  let pack: Layer
  try {
    pack = Schema.decodeUnknownSync(Layer)(candidate, { onExcessProperty: "error" })
  } catch (error) {
    if (Schema.isSchemaError(error)) {
      const formatted = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue)
      for (const issue of formatted.issues) {
        diagnostics.push({
          rule: "schema",
          level: "error",
          path: issuePath(issue.path as readonly PropertyKey[] | undefined),
          message: issue.message,
        })
      }
    } else {
      diagnostics.push({
        rule: "schema",
        level: "error",
        path: "$",
        message: error instanceof Error ? error.message : String(error),
      })
    }
    return emptyReport(diagnostics)
  }

  // Context policy checks per entry.
  for (const [index, entry] of (pack.entries ?? []).entries()) {
    try {
      checkContextPolicies([entry])
    } catch (error) {
      diagnostics.push({
        rule: "context-policy",
        level: "error",
        path: `entries[${index}]`,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // Palette tag limits and mutual exclusivity across all entries.
  const tagCounts = new Map<PaletteTag, number>()
  const activeTags = new Set<PaletteTag>()
  for (const [index, entry] of (pack.entries ?? []).entries()) {
    const tag: unknown = entry.tag
    if (tag === undefined) continue
    if (!isPaletteTag(tag)) {
      diagnostics.push({
        rule: "palette",
        level: "error",
        path: `entries[${index}].tag`,
        message: `unknown palette tag ${JSON.stringify(tag)}`,
      })
      continue
    }
    const next = (tagCounts.get(tag) ?? 0) + 1
    tagCounts.set(tag, next)
    if (next > PALETTE_LIMIT[tag]) {
      diagnostics.push({
        rule: "palette",
        level: "error",
        path: `entries[${index}].tag`,
        message: `${tag} allows at most ${PALETTE_LIMIT[tag]} entries`,
      })
    }
    if (entry.enabled !== false) {
      if (activeTags.has(tag)) {
        diagnostics.push({
          rule: "palette",
          level: "error",
          path: `entries[${index}].tag`,
          message: `${tag} allows at most 1 enabled entry`,
        })
      } else {
        activeTags.add(tag)
      }
    }
  }

  // Asset ID uniqueness & non-emptiness across all collections (including polish.judges).
  const idCollections: readonly [string, readonly { id: string }[] | undefined][] = [
    ...(["entries", "lexicon", "snippets", "format", "products"] as const).map(
      (field): [string, readonly { id: string }[] | undefined] => [field, pack[field]],
    ),
    ["polish.judges", pack.polish?.judges],
  ]
  for (const [field, items] of idCollections) {
    if (!items) continue
    const seen = new Set<string>()
    for (const [index, item] of items.entries()) {
      if (!item.id.trim()) {
        diagnostics.push({
          rule: "asset-id",
          level: "error",
          path: `${field}[${index}].id`,
          message: `${field}[${index}]: empty id`,
        })
      } else if (seen.has(item.id)) {
        diagnostics.push({
          rule: "asset-id",
          level: "error",
          path: `${field}[${index}].id`,
          message: `${field}[${index}]: duplicate id ${item.id}`,
        })
      } else {
        seen.add(item.id)
      }
    }
  }
  for (const [index, item] of (pack.lexicon ?? []).entries()) {
    if (!isValidPattern(item.pattern)) {
      diagnostics.push({
        rule: "lexicon-pattern",
        level: "error",
        path: `lexicon[${index}].pattern`,
        message: `lexicon[${index}]: invalid regular expression`,
      })
    }
  }

  // Entry structural checks (`entryProblem`: sections <= 8, no / or #, non-empty text, tail constraints, etc.).
  for (const [index, entry] of (pack.entries ?? []).entries()) {
    const problem = entryProblem(entry)
    if (problem) {
      diagnostics.push({
        rule: "entry",
        level: "error",
        path: `entries[${index}]`,
        message: problem,
      })
    }
  }

  // Writing pack product constraints + Product `validate`.
  for (const [index, product] of (pack.products ?? []).entries()) {
    if (
      product.role === "world" ||
      (product.shape.kind !== "text" && product.shape.kind !== "list") ||
      product.when ||
      product.recall !== undefined ||
      product.initial !== undefined ||
      (product.fold !== undefined && product.fold !== "latest" && product.fold !== "append")
    ) {
      diagnostics.push({
        rule: "product",
        level: "error",
        path: `products[${index}]`,
        message:
          "unsupported writing pack product (must be chronicle/theater, text/list shape, no when/recall/initial)",
      })
      continue
    }
    try {
      validate(product)
    } catch (error) {
      diagnostics.push({
        rule: "product",
        level: "error",
        path: `products[${index}]`,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // Names validation (mirrors `resolveWithTrace`).
  const validNames: Record<string, string> = {}
  for (const [key, rawVal] of Object.entries(pack.names ?? {})) {
    if (key === "user") {
      diagnostics.push({
        rule: "name",
        level: "error",
        path: `names.${key}`,
        message: "user is supplied by persona.name",
      })
    } else if (!nameOk(rawVal)) {
      diagnostics.push({
        rule: "name",
        level: "error",
        path: `names.${key}`,
        message: "a name is one line with no {{",
      })
    } else {
      validNames[key] = rawVal
    }
  }

  // Unfilled {{hole}} warnings (ignoring {{user}}, which persona fills at runtime).
  const enabledEntries = (pack.entries ?? []).filter((e) => e.enabled !== false)
  const texts: string[] = [
    ...enabledEntries.flatMap((e) => [
      ...(e.title !== undefined ? [e.title] : []),
      ...(e.summary !== undefined ? [e.summary] : []),
      ...(e.judge !== undefined ? [e.judge] : []),
      e.text,
      ...(e.sections ?? []).flatMap((s) => [...(s.title !== undefined ? [s.title] : []), s.text]),
    ]),
    ...(pack.products ?? []).flatMap((p) => [p.text, p.judge ?? ""]),
    ...(pack.snippets ?? []).flatMap((s) => [s.text, s.after ?? ""]),
    ...(pack.polish?.judges ?? []).filter((j) => j.enabled !== false).flatMap((j) => [j.label, j.judge]),
  ]
  const holes = unfilled(texts.join("\n"), validNames).filter((h) => h !== "user")
  for (const hole of holes) {
    diagnostics.push({
      rule: "unfilled-name",
      level: "warn",
      path: "names",
      message: `unfilled placeholder {{${hole}}}`,
      hint: `bind "${hole}" in pack.names, or supply it from the card or per-card bindings`,
    })
  }

  const standingTokens = tokens(
    enabledEntries
      .filter((e) => e.activation === "always")
      .map((e) => e.text)
      .join("\n"),
  )

  return {
    id: pack.id,
    name: pack.name,
    diagnostics,
    holes,
    counts: {
      entries: pack.entries?.length ?? 0,
      enabledEntries: enabledEntries.length,
      products: pack.products?.length ?? 0,
      lexicon: pack.lexicon?.length ?? 0,
      snippets: pack.snippets?.length ?? 0,
      format: pack.format?.length ?? 0,
    },
    tokens: standingTokens,
  }
}
