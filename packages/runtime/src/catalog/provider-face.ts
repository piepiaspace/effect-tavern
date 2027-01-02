// A provider as the catalog reads and writes it: its face, everything but its key, its headers and its proxy, and the
// facts about what the face leaves out, never their values. Browser-safe.
import { capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import { mask } from "@effect-tavern/provider/src/fault.ts"
import { identify, type Names } from "@effect-tavern/provider/src/names.ts"
import { Provider } from "@effect-tavern/provider/src/providers.ts"
import { normalize, plan as planUrl, type Format } from "@effect-tavern/provider/src/url.ts"
import { type Schema, Struct } from "effect"
import { normalizedAsset } from "../storage.ts"

const HIDDEN = ["endpoints", "secret", "headers", "proxy"] as const
const FORMATS = ["anthropic", "openai-compatible", "gemini"] as const satisfies readonly Format[]
/** A provider as the catalog sees and writes it: connection settings (endpoints, secret, headers, proxy) are absent. */
export const ProviderFace = Provider.mapFields(Struct.omit(HIDDEN))
type StoredProvider = typeof Provider.Encoded
export const providerFace = (p: StoredProvider): Schema.Json => normalizedAsset("provider", p)
const endpointFact = (format: Format, ep: { readonly url: string; readonly exactPrefix?: boolean }): Schema.Json => {
  const base = { url: mask(ep.url), ...(ep.exactPrefix ? { exactPrefix: true } : {}) }
  try {
    const planned = planUrl(format, normalize(format, ep.url, ep.exactPrefix ? "exact-prefix" : "infer"))
    return { ...base, request: mask(planned.generate), models: mask(planned.models) }
  } catch (e) {
    return { ...base, error: mask(e instanceof Error ? e.message : String(e)) }
  }
}
/** Read-only connection facts for a provider: never exposes keys, header values, or proxy URLs. */
export const providerFacts = (p: StoredProvider): { readonly [k: string]: Schema.Json } => ({
  hasKey: p.secret !== undefined,
  headerNames: Object.keys(p.headers ?? {}),
  proxy: p.proxy === undefined ? "install" : p.proxy === false ? "none" : p.proxy === "system" ? "system" : "own",
  defaultFormat: p.defaultFormat,
  endpoints: Object.fromEntries(
    FORMATS.flatMap((f) => (p.endpoints[f] ? [[f, endpointFact(f, p.endpoints[f])] as const] : [])),
  ),
})
/** What each of a provider's models runs as here (its wire format and the capabilities in force), beside what the model
 *  directory claims of the name. An id listed twice is its first entry, as a request resolves it. */
export const providerModelFacts = (
  face: Pick<StoredProvider, "defaultFormat" | "models">,
  names: Names,
): { readonly [id: string]: Schema.Json } => {
  const facts = new Map<string, Schema.Json>()
  for (const m of face.models) {
    if (facts.has(m.id)) continue
    const format = m.format ?? face.defaultFormat
    const { known, matchedId } = identify(names, m.id)
    facts.set(m.id, {
      format,
      capabilities: { ...capabilities({ format, capabilities: m.capabilities }) },
      ...(known && matchedId !== undefined && { claimed: { matchedId, ...Struct.omit(known, ["owner", "family"]) } }),
    })
  }
  return Object.fromEntries(facts)
}
/** A face written back over the stored provider: what it leaves out stays as stored. */
export const mergeProviderFace = (stored: StoredProvider, face: Schema.Json): StoredProvider => {
  const kept = Object.fromEntries(HIDDEN.filter((k) => stored[k] !== undefined).map((k) => [k, stored[k]]))
  return { ...(face as object), ...kept } as unknown as StoredProvider
}
