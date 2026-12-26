import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { ChatModelPair } from "@effect-tavern/runtime/src/chat.ts"

export const chatModelsForSession = (
  resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
    session?: string,
  ) => { pair: ChatModelPair; model: Model },
  session: () => string,
) => ({
  resolve: (pair: ChatModelPair | undefined, onExchange?: OnExchange) => {
    const sessionId = session()
    return { ...resolve(pair, onExchange, sessionId), sessionId }
  },
})
