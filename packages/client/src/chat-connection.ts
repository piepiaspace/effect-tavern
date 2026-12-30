// What a conversation's next request would run on, as far as the client can tell without sending one: the pair its
// settings name or, in Agent, Tavern Author's own for its chat task, that pair's entry, and why a request on it could not
// get through. Playground is no role's: with no model of its own it has none. An incident asks
// before it starts its own analysis: the connection that just refused the story's call would refuse the analysis too.
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import { connectionCodes } from "@effect-tavern/provider/src/fault.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { IncidentEvidence, UpstreamError } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ChatModelPair, ChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { AUTHOR, roleOf, settingsOf } from "./agents.ts"

export const entryOf = (ps: readonly Provider[], pair: ChatModelPair | null | undefined) => {
  if (!pair) return undefined
  const provider = ps.find((p) => p.id === pair.provider)
  const model = provider?.models.find((m) => m.id === pair.model)
  return provider && model ? { provider, model } : undefined
}

/** What an Agent chat's unset settings are: the author's for its chat task. */
const authorHere = (settings: Pick<ChatSettings, "mode">, roles: readonly ResolvedAgent[]) =>
  settings.mode === "agent" ? settingsOf(roleOf(roles, AUTHOR), "chat") : {}
/** What a chat's unset settings run on (the server's ChatInherited): the author's model in Agent and none in Playground,
 *  the effort it runs at (`effortHere`), and that connection's own output cap. */
export const inheritedHere = (
  settings: Pick<ChatSettings, "mode">,
  roles: readonly ResolvedAgent[],
  ps: readonly Provider[],
): ChatInherited => {
  const pair = authorHere(settings, roles).model ?? null
  const m = entryOf(ps, pair)?.model
  const effort = effortHere(settings, roles, m)
  return {
    model: pair,
    ...(effort && { effort }),
    ...(m?.maxOutputTokens !== undefined &&
      Number.isInteger(m.maxOutputTokens) &&
      m.maxOutputTokens > 0 && {
        maxOutputTokens: m.maxOutputTokens,
      }),
  }
}

/** The effort a chat's request runs at while its settings name none: the author's in Agent, else the model's own. */
export const effortHere = (
  settings: Pick<ChatSettings, "mode">,
  roles: readonly ResolvedAgent[],
  model: { readonly effort?: Effort } | undefined,
): Effort | undefined => authorHere(settings, roles).effort ?? model?.effort

/** The setting that has to change before a request can get through: the model, or the provider's connection. */
export type Blocked = { readonly at: "model" } | { readonly at: "providers"; readonly id: ProviderId }

/** The connection itself refused or never answered: its key, its account, its address. A request the upstream read and
 *  turned down (a 400, a 429, a 500) says nothing against the next one. */
const refusesAll = (e: UpstreamError): boolean =>
  Object.hasOwn(connectionCodes, e.code) ||
  (e.code === "upstream" && (e.status === undefined ? e.body === undefined : [401, 402, 403, 407].includes(e.status)))

export const blockedBy = (
  settings: Pick<ChatSettings, "model" | "mode">,
  roles: readonly ResolvedAgent[],
  ps: readonly Provider[],
  evidence?: IncidentEvidence,
): Blocked | undefined => {
  const entry = entryOf(ps, settings.model ?? authorHere(settings, roles).model)
  if (!entry) return { at: "model" }
  const { provider, model } = entry
  const upstream = evidence?.route?.provider === provider.id ? evidence.request.upstream : undefined
  return provider.enabled &&
    provider.secret &&
    provider.endpoints[model.format ?? provider.defaultFormat]?.url.trim() &&
    !(upstream && refusesAll(upstream))
    ? undefined
    : { at: "providers", id: provider.id }
}
