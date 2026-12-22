import type { Assembly } from "./assembly.ts"
import { catalogOfTheater, type Catalog, type Theater } from "./theater.ts"

export interface MediaIndex {
  readonly theatersById: ReadonlyMap<string, Theater>
  readonly theaterCatalogId: ReadonlyMap<string, string>
  readonly catalogsById: ReadonlyMap<string, Catalog>
  readonly catalogItemIds: ReadonlyMap<string, ReadonlySet<string>>
}

/** Precompute theater/catalog lookup tables once per Assembly so per-node media projection avoids schema walks and linear scans. */
export const indexMedia = (theaters: readonly Theater[], catalogs: readonly Catalog[]): MediaIndex => {
  const theatersById = new Map<string, Theater>()
  const theaterCatalogId = new Map<string, string>()
  for (const t of theaters) {
    if (!theatersById.has(t.id)) {
      theatersById.set(t.id, t)
      const catId = catalogOfTheater(t)
      if (catId !== undefined) theaterCatalogId.set(t.id, catId)
    }
  }
  const catalogsById = new Map<string, Catalog>()
  const catalogItemIds = new Map<string, ReadonlySet<string>>()
  for (const c of catalogs) {
    if (!catalogsById.has(c.id)) {
      catalogsById.set(c.id, c)
      catalogItemIds.set(c.id, new Set(c.items.map((item) => item.id)))
    }
  }
  return { theatersById, theaterCatalogId, catalogsById, catalogItemIds }
}

const assemblyMediaIndexes = new WeakMap<Assembly, MediaIndex>()
export const mediaIndexOf = (a: Assembly): MediaIndex => {
  let hit = assemblyMediaIndexes.get(a)
  if (!hit) {
    hit = indexMedia(a.resolved.theaters, a.catalogs)
    assemblyMediaIndexes.set(a, hit)
  }
  return hit
}

export const resolveTheaterCatalog = (
  index: MediaIndex | undefined,
  theaters: readonly Theater[],
  catalogs: readonly Catalog[],
  theaterId: string,
): { readonly id: string; readonly hasItem: (id: string) => boolean } | undefined => {
  if (index) {
    const id = index.theaterCatalogId.get(theaterId)
    const items = id !== undefined ? index.catalogItemIds.get(id) : undefined
    return id !== undefined && items ? { id, hasItem: (x: string) => items.has(x) } : undefined
  }
  const theater = theaters.find((t) => t.id === theaterId)
  const id = theater ? catalogOfTheater(theater) : undefined
  const cat = id ? catalogs.find((c) => c.id === id) : undefined
  return cat ? { id: cat.id, hasItem: (x: string) => cat.items.some((item) => item.id === x) } : undefined
}
