import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { ResolvedWork } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ChatModelPair } from "@effect-tavern/runtime/src/chat.ts"

export const chatModelsForSession = (
  resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
    session?: string,
    own?: Pick<ResolvedWork, "agent" | "work">,
  ) => { pair: ChatModelPair; model: Model },
  session: () => string,
) => ({
  resolve: (pair: ChatModelPair | undefined, onExchange?: OnExchange, own?: Pick<ResolvedWork, "agent" | "work">) => {
    const sessionId = session()
    return { ...resolve(pair, onExchange, sessionId, own), sessionId }
  },
})
