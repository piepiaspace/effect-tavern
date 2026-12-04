/// <reference types="bun" />
import { basename } from "node:path"
import { PackId } from "../src/ids.ts"
import { decodeLayer, entryProblem, type Layer } from "../src/layer.ts"
import { checkPackValue, RESERVED_PACK_IDS, type PackCheckReport } from "../src/pack-check.ts"

/** Parse a writing pack file (.pack.json, .json, .yaml, .yml). */
export const parsePack = (text: string): unknown => {
  const trimmed = text.trimStart()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return JSON.parse(text)
  return Bun.YAML.parse(text)
}

/** Derive a safe fallback PackId from a filename when a UI-exported .pack.json omits `id`. */
export const packIdFromFilename = (file: string): string => {
  const stem = basename(file)
    .replace(/\.(pack\.json|json|ya?ml)$/i, "")
    .trim()
    .replace(/[/#\s]+/g, "-")
  return stem && !RESERVED_PACK_IDS.has(stem) ? stem : "pack"
}

export const printPack = (pack: Layer, format: "json" | "yaml" = "json"): string =>
  format === "yaml" ? Bun.YAML.stringify(pack, null, 2) : `${JSON.stringify(pack, null, 2)}\n`

/** Read and strictly validate a writing pack file for offline CLI tools (`card view --pack`, `card test --pack`, `pack install`). */
export const readPack = async (path: string | URL, options: { id?: string } = {}): Promise<Layer> => {
  const file = Bun.file(path)
  if (!(await file.exists())) throw new Error(`pack file not found: ${String(path)}`)
  const raw = parsePack(await file.text())
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${String(path)}: expected a writing pack object`)
  }
  const obj = raw as Record<string, unknown>
  const id = options.id ?? (typeof obj.id === "string" ? obj.id : packIdFromFilename(String(path)))
  if (RESERVED_PACK_IDS.has(id)) throw new Error(`${id}: a reserved pack id`)
  if (id.includes("/")) throw new Error(`${id}: a pack id has no /`)
  const decoded = decodeLayer({ ...obj, id: PackId.make(id) })
  for (const [index, entry] of (decoded.entries ?? []).entries()) {
    const problem = entryProblem(entry)
    if (problem) throw new Error(`${String(path)} entries[${index}]: ${problem}`)
  }
  return decoded
}

export const checkPack = (source: string, options: { fallbackId?: string } = {}): PackCheckReport => {
  try {
    return checkPackValue(parsePack(source), options)
  } catch (e) {
    return {
      ...checkPackValue(undefined),
      diagnostics: [
        {
          rule: "schema",
          level: "error",
          path: "$",
          message: `the file is not valid JSON/YAML: ${(e instanceof Error ? e.message : String(e)).replace(/^YAML Parse error:\s*/, "")}`,
        },
      ],
    }
  }
}
