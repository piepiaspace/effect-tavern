// Models as the menus and lists name them: the display name (provider names.ts `identify`), only where two share it
// what parts them, and the one order they and their providers are listed in.
import { identify, type Names } from "@effect-tavern/provider/src/names.ts"

/** Letters whatever their case, numbers by value (5.4 before 5.10), Chinese by pinyin; the same in either language of
 *  the interface. */
const { compare } = new Intl.Collator("zh", { numeric: true })
/** The order of every list of providers and models: by name, then by id where two share one. */
export const byName = (a: { name: string; id: string }, b: { name: string; id: string }): number =>
  compare(a.name, b.name) || compare(a.id, b.id)

/** Model ids in the order of their display names. A provider's stored list is in the order they were added, which no
 *  view shows. */
export const sortedModels = <T extends string>(ids: readonly T[], names: Names = {}): T[] =>
  ids
    .map((id) => ({ id, name: identify(names, id).displayName }))
    .sort(byName)
    .map((m) => m.id)

/** Model ids under their owners (`identify`), owners and models each in order. */
export const groupedModels = <T extends string>(ids: readonly T[], names: Names = {}): [string, T[]][] => {
  const by = new Map<string, T[]>()
  for (const id of sortedModels(ids, names)) {
    const { owner } = identify(names, id)
    const group = by.get(owner)
    if (group) group.push(id)
    else by.set(owner, [id])
  }
  return [...by].sort(([a], [b]) => compare(a, b))
}

/** The display names more than one of `ids` goes by. */
export const sharedNames = (ids: readonly string[], names: Names = {}): ReadonlySet<string> => {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const id of ids) {
    const { displayName } = identify(names, id)
    if (seen.has(displayName)) shared.add(displayName)
    seen.add(displayName)
  }
  return shared
}

/** Models as menu rows: the display name, the provider to sort/search by, and where two share a name a `detail`: the
 *  provider, or the id's path (else bare id) where that provider lists both. */
export const modelRows = <M extends { provider: { id: string; name: string }; id: string }>(
  models: readonly M[],
  value: (m: M) => string,
  names: Names = {},
) => {
  const shared = sharedNames(
    models.map((m) => m.id),
    names,
  )
  const within = new Map(
    Array.from(new Set(models.map((m) => m.provider.id)), (p) => [
      p,
      sharedNames(
        models.filter((m) => m.provider.id === p).map((m) => m.id),
        names,
      ),
    ]),
  )
  return models.map((m) => {
    const { path, bare, displayName } = identify(names, m.id)
    const detail = (within.get(m.provider.id)!.has(displayName) && (path || bare)) || m.provider.name
    return {
      value: value(m),
      label: displayName,
      ...(shared.has(displayName) && { detail }),
      provider: { id: m.provider.id, name: m.provider.name },
      glyph: m.id,
    }
  })
}
