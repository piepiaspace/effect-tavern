// A draft resolves its model locally. The drawer checks the active mode against the same protocol rules as the server.
import { capabilities } from "@effect-tavern/provider/src/capabilities.ts"
import {
  chatSamplingDefaults,
  checkProtocolCompatibility,
  type ProtocolConflictItem,
} from "@effect-tavern/provider/src/protocol.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { effectiveChatSettings, type ChatModelPair, type ChatSettings } from "@effect-tavern/runtime/src/chat.ts"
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

export const chatConflicts = (
  settings: ChatSettings,
  inherited: ChatInherited,
  ps: readonly Provider[],
  hatList: readonly Hat[],
): ProtocolConflictItem[] => {
  const s = effectiveChatSettings(settings)
  const e = entryOf(ps, s.model ?? inherited.model)
  if (!e) return []
  const format = e.model.format ?? e.provider.defaultFormat
  const caps = capabilities({ format, ...(e.model.capabilities && { capabilities: e.model.capabilities }) })
  return checkProtocolCompatibility(
    { format, tools: caps.tools, prefill: caps.prefill, ...(e.model.effort && { effort: e.model.effort }) },
    hatProtocol(s.hat ? hatList.find((h) => h.id === s.hat) : undefined),
    s.mode === "agent" ? ["agent"] : [],
    {
      effort: s.effort,
      sampling: { ...chatSamplingDefaults(format, s.effort ?? e.model.effort, e.model.chatSampling), ...s.sampling },
    },
  )
}
