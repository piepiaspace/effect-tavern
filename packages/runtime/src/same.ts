/** Two plain JSON-like values with the same content. */
export const sameValue = (a: unknown, b: unknown): boolean => {
  if (Object.is(a, b)) return true
  if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameValue(a[i], b[i])) return false
    return true
  }
  if (Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  const oa = a as Record<string, unknown>
  const ob = b as Record<string, unknown>
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i]
    if (!Object.prototype.hasOwnProperty.call(ob, k) || !sameValue(oa[k], ob[k])) return false
  }
  return true
}

/** The same rows switched on, read against flags taken earlier: a fixed card is edited in place. */
export const sameFlags = (
  a: readonly (boolean | undefined)[] | undefined,
  b: readonly { on?: boolean }[] | undefined,
) => {
  if (!a) return !b
  if (!b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i].on) return false
  return true
}
