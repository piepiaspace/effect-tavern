import type { Message } from "@effect-tavern/provider/src/call.ts"
import type { AgentMailbox } from "./types.ts"

/** Messages are only admitted at a batch boundary, after all tool calls have a matching result. */
export const makeAgentMailbox = (): AgentMailbox & {
  readonly pending: () => { readonly steering: number; readonly followUp: number }
} => {
  const steering: Message[] = []
  const followUps: Message[] = []
  return {
    steer: (message) => steering.push(message),
    followUp: (message) => followUps.push(message),
    takeBoundary: (hadToolCalls) => {
      const immediate = steering.splice(0)
      if (hadToolCalls || immediate.length > 0) return immediate
      return followUps.splice(0)
    },
    pendingSnapshot: () => ({ steering: [...steering], followUp: [...followUps] }),
    restorePending: (pending) => {
      const restore = (current: Message[], persisted: readonly Message[]) => {
        const seen = new Set(current.map((message) => JSON.stringify(message)))
        const earlier = persisted.filter((message) => {
          const key = JSON.stringify(message)
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        current.splice(0, current.length, ...earlier, ...current)
      }
      restore(steering, pending.steering)
      restore(followUps, pending.followUp)
    },
    pending: () => ({ steering: steering.length, followUp: followUps.length }),
  }
}
