// Zero-dependency wire cache-strip and prefix-diff helpers.
// Kept free of `effect`, `ai`, `@ai-sdk/*`, and Node imports so lightweight tools (`tavern-inspect`) and the web
// client share the exact same Anthropic `cacheControl` stripping and prefix fingerprinting logic as the provider.

const isPlainObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

/** Strip `providerOptions.anthropic.cacheControl` from a message, deleting an empty `anthropic` bag and omitting an
 *  empty `providerOptions` key. Returns the original reference unchanged when `cacheControl` is absent. */
export const withoutCacheControl = (message: unknown): unknown => {
  if (!isPlainObj(message)) return message
  const providerOptions = message["providerOptions"]
  if (!isPlainObj(providerOptions)) return message
  const anthropic = providerOptions["anthropic"]
  if (!isPlainObj(anthropic) || !("cacheControl" in anthropic)) return message
  const { cacheControl: _cacheControl, ...restAnthropic } = anthropic
  const nextOptions: Record<string, unknown> = { ...providerOptions }
  if (Object.keys(restAnthropic).length) nextOptions["anthropic"] = restAnthropic
  else delete nextOptions["anthropic"]
  const { providerOptions: _prev, ...rest } = message
  return Object.keys(nextOptions).length ? { ...rest, providerOptions: nextOptions } : rest
}

/** Deterministic wire fingerprint of a message after stripping Anthropic `cacheControl`. */
export const wireFingerprint = (message: unknown): string => JSON.stringify(withoutCacheControl(message)) ?? ""

/** Count leading messages whose wire fingerprints match across two requests, ignoring Anthropic `cacheControl`. */
export const sharedWirePrefix = (prev: readonly unknown[], curr: readonly unknown[]): number => {
  const limit = Math.min(prev.length, curr.length)
  let shared = 0
  while (shared < limit && wireFingerprint(prev[shared]) === wireFingerprint(curr[shared])) shared++
  return shared
}
