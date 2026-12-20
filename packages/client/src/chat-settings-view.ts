// What the Run settings panel reads beside the settings (#352): what naming nothing runs on, as the client can tell it
// before the server has (a draft), the tool groups a conversation may offer, and the protocol conflicts the next
// request would meet, by the check the server runs (provider protocol.ts) on the same model, hat and tools.
import { capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import { checkProtocolCompatibility, type ProtocolConflictItem } from "@effect-tavern/provider/src/protocol.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { ChatModelPair, ChatSettings, ChatToolGroup } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { hatProtocol } from "@effect-tavern/runtime/src/hat-messages.ts"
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

/** The groups a conversation offers to turn on: the catalog's, diagnostics only on one bound to an incident; the code
 *  sandbox is not offered to a conversation yet (runtime chat-tools.ts). */
export const offeredGroups = (granted: boolean): readonly ChatToolGroup[] =>
  granted ? ["docs", "diagnostics", "settings", "workshop", "story"] : ["docs", "settings", "workshop", "story"]

/** The conflicts the next request would be refused for, on the model it would run on. Tools stand by their groups: the
 *  check reads whether there are any and names them, and the codes are what the panel words. */
export const chatConflicts = (
  s: ChatSettings,
  inherited: ChatInherited,
  ps: readonly Provider[],
  hatList: readonly Hat[],
  granted: boolean,
): ProtocolConflictItem[] => {
  const e = entryOf(ps, s.model ?? inherited.model)
  if (!e) return []
  const format = e.model.format ?? e.provider.defaultFormat
  const caps = capabilities({ format, ...(e.model.capabilities && { capabilities: e.model.capabilities }) })
  const offered = offeredGroups(granted)
  const tools = (s.enabledToolGroups ?? []).filter((g) => offered.includes(g))
  return checkProtocolCompatibility(
    { format, tools: caps.tools, prefill: caps.prefill, ...(e.model.effort && { effort: e.model.effort }) },
    hatProtocol(s.hat ? hatList.find((h) => h.id === s.hat) : undefined),
    tools,
    { effort: s.effort, sampling: { ...e.model.chatSampling, ...s.sampling } },
  )
}
