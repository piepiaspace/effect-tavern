// Models as the menus and lists name them: the bare name (provider names.ts `splitId`), and only where two share it what
// parts them.
import { splitId } from "@effect-tavern/provider/src/names.ts"

/** The bare names more than one of `ids` goes by. */
export const sharedNames = (ids: readonly string[]): ReadonlySet<string> => {
  const seen = new Set<string>()
  const shared = new Set<string>()
  for (const id of ids) {
    const { bare } = splitId(id)
    if (seen.has(bare)) shared.add(bare)
    seen.add(bare)
  }
  return shared
}

/** Models as menu rows: the bare name, the provider's name to search by, and where two share a name a `detail`: the
 *  provider, or the id's path where that provider lists both. */
export const modelRows = <M extends { provider: { id: string; name: string }; id: string }>(
  models: readonly M[],
  value: (m: M) => string,
) => {
  const shared = sharedNames(models.map((m) => m.id))
  const within = new Map(
    Array.from(new Set(models.map((m) => m.provider.id)), (p) => [
      p,
      sharedNames(models.filter((m) => m.provider.id === p).map((m) => m.id)),
    ]),
  )
  return models.map((m) => {
    const { path, bare } = splitId(m.id)
    const detail = (within.get(m.provider.id)!.has(bare) && path) || m.provider.name
    return {
      value: value(m),
      label: bare,
      ...(shared.has(bare) && { detail }),
      provider: { id: m.provider.id, name: m.provider.name },
      glyph: m.id,
    }
  })
}
