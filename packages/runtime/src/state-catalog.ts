import type { Schema, SchemaRepresentation } from "effect"
import { selectVisibleUnionBranch } from "./state-representation.ts"
import {
  StateError,
  deref,
  mergeAnnotations,
  readAnnotations,
  repAnnotations,
  type CompiledState,
  type CatalogLike,
  type StateAnnotations,
} from "./state.ts"

/** Include live choices for catalogs referenced by the state contract. */
export const catalogSelectionHints = (
  compiled: CompiledState,
  catalogs: readonly CatalogLike[],
  isOpen: (when: unknown) => boolean,
): string => {
  const referenced = new Set<string>()
  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return
    const object = node as Record<string, unknown>
    if (typeof object["x-catalog"] === "string") referenced.add(object["x-catalog"])
    Object.values(object).forEach(visit)
  }
  visit(compiled.spec.schema)
  const choices = catalogs
    .filter((catalog) => referenced.has(catalog.id))
    .map((catalog) => {
      const ids = catalog.items.filter((item) => item.when === undefined || isOpen(item.when)).map((item) => item.id)
      return `// @x-catalog ${JSON.stringify(catalog.id)} available IDs ${JSON.stringify(ids)}`
    })
  return choices.length
    ? [
        "// New selections must use currently available catalog IDs. Unchanged historical selections may be retained.",
        ...choices,
      ]
        .join("\n")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029")
    : ""
}

/** Validate new catalog selections against this turn's availability, retaining unchanged historical picks. */
export const validateCatalogChanges = (
  compiled: CompiledState,
  base: Schema.Json,
  next: Schema.Json,
  catalogs: readonly CatalogLike[],
  isOpen: (when: unknown) => boolean,
): void => {
  const refs = compiled.representation.references
  const walk = (
    rep: SchemaRepresentation.Representation,
    before: unknown,
    value: Schema.Json,
    outer: StateAnnotations = {},
  ): void => {
    if (before === value) return
    const node = deref(rep, refs)
    const annotations = mergeAnnotations(outer, readAnnotations(repAnnotations(node)))
    const catalog = catalogs.find((catalog) => catalog.id === annotations.catalog)
    if (
      catalog &&
      value !== null &&
      !catalog.items.some((item) => item.id === value && (item.when === undefined || isOpen(item.when)))
    )
      throw new StateError({ message: `unavailable catalog selection ${JSON.stringify(value)} in ${catalog.id}` })
    if (node._tag === "Union") {
      const branch = selectVisibleUnionBranch(node.types, refs, value)
      if (branch) walk(branch, before, value, annotations)
    } else if (node._tag === "Arrays" && Array.isArray(value)) {
      value.forEach((item, index) => {
        const element = node.elements[index]
        const type = element?.type ?? node.rest[0]
        if (type)
          walk(type, Array.isArray(before) ? before[index] : undefined, item, readAnnotations(element?.annotations))
      })
    } else if (node._tag === "Objects" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      for (const [key, item] of Object.entries(value)) {
        const property = node.propertySignatures.find((property) => String(property.name) === key)
        const type =
          property?.type ?? node.indexSignatures.find((index) => deref(index.type, refs)._tag !== "Never")?.type
        if (type)
          walk(
            type,
            before !== null && typeof before === "object" ? (before as Record<string, unknown>)[key] : undefined,
            item,
            readAnnotations(property?.annotations),
          )
      }
    }
  }
  walk(compiled.representation.representation, base, next)
}
