// Models as the menus and lists name them: the display name (provider names.ts `identify`), and only where two share it
// what parts them.
import { identify, type Names } from "@effect-tavern/provider/src/names.ts"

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
