// Pure static validation for writing packs (`Layer`), mirroring `author.ts` `checkValue` for cards.
// `decodeLayer` and `resolveWithTrace` are fail-fast or silent-drop to protect live sessions; this collector reports
// every schema, palette, entry, product, name, and unfilled-hole diagnostic in one pass.
import { Schema, SchemaIssue } from "effect"
import { PackId } from "./ids.ts"
import {
  entryProblem,
  entryTexts,
  Layer,
  nameProblem,
  packIdCollections,
  packProductProblem,
  paletteIssues,
} from "./layer.ts"
import type { Diagnostic } from "./lint.ts"
import { assetIdIssues, checkContextPolicies } from "./lore.ts"
import { unfilled } from "./names.ts"
import { isValidPattern } from "./polish.ts"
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
  for (const err of paletteIssues(pack.entries)) {
    diagnostics.push({
      rule: "palette",
      level: "error",
      path: `entries[${err.index}].tag`,
      message: err.message,
    })
  }

  // Asset ID uniqueness & non-emptiness across all collections (including polish.judges).
  for (const [field, items] of packIdCollections(pack)) {
    for (const err of assetIdIssues(field, items)) {
      diagnostics.push({
        rule: "asset-id",
        level: "error",
        path: `${field}[${err.index}].id`,
        message: err.message,
      })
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
    const message = packProductProblem(product)
    if (message) diagnostics.push({ rule: "product", level: "error", path: `products[${index}]`, message })
  }

  // Names validation (mirrors `resolveWithTrace`).
  const validNames: Record<string, string> = {}
  for (const [key, rawVal] of Object.entries(pack.names ?? {})) {
    const message = nameProblem(key, rawVal)
    if (message) diagnostics.push({ rule: "name", level: "error", path: `names.${key}`, message })
    else validNames[key] = rawVal
  }

  // Unfilled {{hole}} warnings (ignoring {{user}}, which persona fills at runtime).
  const enabledEntries = (pack.entries ?? []).filter((e) => e.enabled !== false)
  const texts: string[] = [
    ...enabledEntries.flatMap(entryTexts),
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
