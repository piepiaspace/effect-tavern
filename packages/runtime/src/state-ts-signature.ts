import type { SchemaRepresentation } from "effect"
import { renderTsType } from "./state-schema.ts"

const safeTypeName = (raw: string): string => {
  const name = raw.replace(/[^A-Za-z0-9_$]/g, "_")
  return /^[A-Za-z_$]/.test(name) ? name : `Ref_${name}`
}

export const renderTsSignature = (
  rep: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
): string => {
  const names: Record<string, string> = {}
  const used = new Set<string>()
  for (const ref of Object.keys(refs)) {
    const base = `Ref_${safeTypeName(ref)}`
    let name = base
    let suffix = 2
    while (used.has(name)) name = `${base}_${suffix++}`
    names[ref] = name
    used.add(name)
  }
  const state = `type State = ${renderTsType(rep, refs, 0, new Set(), names)};`
  const declarations = Object.entries(refs)
    .map(([ref, target]) => `type ${names[ref]} = ${renderTsType(target, refs, 0, new Set([ref]), names)};`)
    .join("\n")
  return declarations ? `${state}\n${declarations}` : state
}
