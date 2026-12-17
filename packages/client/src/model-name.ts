// How a model is named on screen: the bare id, and what parts two models of one name.

/** A model id without the path a relay files it under (`anthropic/claude-opus-5-5` is `claude-opus-5-5`). */
export const bareModel = (id: string): string => id.slice(id.lastIndexOf("/") + 1) || id

/** Models as menu rows: the bare name, the provider's name to search by, and only where two share a name a `detail` that
 *  parts them: the provider, or the id's path where one provider lists both. */
export const modelRows = <M extends { provider: { id: string; name: string }; id: string }>(
  models: readonly M[],
  value: (m: M) => string,
) => {
  const seen = new Map<string, M[]>()
  for (const m of models) seen.set(bareModel(m.id), [...(seen.get(bareModel(m.id)) ?? []), m])
  return models.map((m) => {
    const label = bareModel(m.id)
    const twins = seen.get(label)!.filter((x) => x !== m)
    const path = m.id.slice(0, Math.max(0, m.id.lastIndexOf("/")))
    const detail = (twins.some((x) => x.provider.id === m.provider.id) && path) || m.provider.name
    return { value: value(m), label, ...(twins.length > 0 && { detail }), provider: m.provider.name, glyph: m.id }
  })
}
