import type { SchemaRepresentation } from "effect"
import { deref } from "./state-schema.ts"

const COMPLEX_LEAF_LIMIT = 16

/** Recursively judge whether a compiled state schema exceeds zero-code `SparseDraft` (`calls.obj`):
 *  dynamic dictionaries (`indexSignatures`), variable collections (`Arrays`), recursive `$ref`,
 *  deep nesting (>= 2 object levels below root), multi-branch structural unions, or > 16 leaves.
 *  Allows shallow static scalar groupings (e.g. `boat: { aboard, moor }`) to stay on `calls.obj`. */
export const isComplexRepresentation = (
  root: SchemaRepresentation.Representation,
  refs: SchemaRepresentation.References,
): boolean => {
  let leaves = 0
  const visit = (raw: SchemaRepresentation.Representation, depth: number, seen: ReadonlySet<string>): boolean => {
    if (raw._tag === "Reference") {
      if (seen.has(raw.$ref)) return true
      const target = refs[raw.$ref]
      if (!target) return false
      const nextSeen = new Set(seen)
      nextSeen.add(raw.$ref)
      return visit(target, depth, nextSeen)
    }
    if (raw._tag === "Arrays") return true
    if (raw._tag === "Objects") {
      if (depth >= 2) return true
      if (raw.indexSignatures.some((s) => deref(s.type, refs)._tag !== "Never")) return true
      for (const prop of raw.propertySignatures) {
        if (visit(prop.type, depth + 1, seen)) return true
      }
      return false
    }
    if (raw._tag === "Union") {
      const nonNull = raw.types.filter((t) => deref(t, refs)._tag !== "Null")
      if (nonNull.length === 1) return visit(nonNull[0], depth, seen)
      if (
        nonNull.length > 0 &&
        nonNull.every((t) => {
          const d = deref(t, refs)
          return (
            d._tag === "Literal" &&
            (typeof d.literal === "string" || typeof d.literal === "number" || typeof d.literal === "boolean")
          )
        })
      ) {
        leaves++
        return leaves > COMPLEX_LEAF_LIMIT
      }
      for (const t of nonNull) {
        const d = deref(t, refs)
        if (d._tag === "Objects" || d._tag === "Arrays" || visit(t, depth, seen)) return true
      }
      return nonNull.length > 2
    }
    leaves++
    return leaves > COMPLEX_LEAF_LIMIT
  }
  return visit(root, 0, new Set())
}
