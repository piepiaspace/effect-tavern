// What a conversation's next request would run on, as far as the client can tell without sending one: the pair its
// settings name or the main model, that pair's entry, and why a request on it could not get through. An incident asks
// before it starts its own analysis: the connection that just refused the story's call would refuse the analysis too.
import { connectionCodes } from "@effect-tavern/provider/src/fault.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { IncidentEvidence, UpstreamError } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import type { ChatModelPair, ChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"

export const entryOf = (ps: readonly Provider[], pair: ChatModelPair | null | undefined) => {
  if (!pair) return undefined
  const provider = ps.find((p) => p.id === pair.provider)
  const model = provider?.models.find((m) => m.id === pair.model)
  return provider && model ? { provider, model } : undefined
}

/** The main model and its connection's own effort and output cap: what `{}` runs on (the server's ChatInherited). */
export const inheritedHere = (route: Routing, ps: readonly Provider[]): ChatInherited => {
  const pair = route.default ?? null
  const m = entryOf(ps, pair)?.model
  return {
    model: pair,
    ...(m?.effort && { effort: m.effort }),
    ...(m?.maxOutputTokens !== undefined &&
      Number.isInteger(m.maxOutputTokens) &&
      m.maxOutputTokens > 0 && {
        maxOutputTokens: m.maxOutputTokens,
      }),
  }
}

/** The setting that has to change before a request can get through: the main model, or the provider's connection. */
export type Blocked = { readonly at: "routing" } | { readonly at: "providers"; readonly provider: ProviderId }

/** The connection itself refused or never answered: its key, its account, its address. A request the upstream read and
 *  turned down (a 400, a 429, a 500) says nothing against the next one. */
const refusesAll = (e: UpstreamError): boolean =>
  Object.hasOwn(connectionCodes, e.code) ||
  (e.code === "upstream" && (e.status === undefined ? e.body === undefined : [401, 402, 403, 407].includes(e.status)))

export const blockedBy = (
  settings: Pick<ChatSettings, "model">,
  route: Routing,
  ps: readonly Provider[],
  evidence?: IncidentEvidence,
): Blocked | undefined => {
  const entry = entryOf(ps, settings.model ?? route.default)
  if (!entry) return { at: "routing" }
  const { provider, model } = entry
  const upstream = evidence?.route?.provider === provider.id ? evidence.request.upstream : undefined
  return provider.enabled &&
    provider.secret &&
    provider.endpoints[model.format ?? provider.defaultFormat]?.url.trim() &&
    !(upstream && refusesAll(upstream))
    ? undefined
    : { at: "providers", provider: provider.id }
}
