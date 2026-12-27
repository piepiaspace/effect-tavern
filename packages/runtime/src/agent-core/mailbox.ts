import type { Message } from "@effect-tavern/provider/src/call.ts"
import { tagMessageSource } from "./provenance.ts"
import type { AgentMailbox } from "./types.ts"

/** Messages are only admitted at a batch boundary, after all tool calls have a matching result. */
export const makeAgentMailbox = (): AgentMailbox & {
  readonly pending: () => { readonly steering: number; readonly followUp: number }
} => {
  const steering: Message[] = []
  const followUps: Message[] = []
  const tagSteering = (m: Message) =>
    tagMessageSource({ ...m }, { kind: "runtime", path: "agent.steering", label: "Steering" })
  const tagFollowUp = (m: Message) =>
    tagMessageSource({ ...m }, { kind: "runtime", path: "agent.followUp", label: "Follow-up" })
  return {
    steer: (message) => steering.push(tagSteering(message)),
    followUp: (message) => followUps.push(tagFollowUp(message)),
    takeBoundary: (hadToolCalls) => {
      const immediate = steering.splice(0)
      if (hadToolCalls || immediate.length > 0) return immediate
      return followUps.splice(0)
    },
    pendingSnapshot: () => ({ steering: [...steering], followUp: [...followUps] }),
    restorePending: (pending) => {
      const restore = (current: Message[], persisted: readonly Message[], tag: (m: Message) => Message) => {
        const seen = new Set(current.map((message) => JSON.stringify(message)))
        const earlier = persisted
          .filter((message) => {
            const key = JSON.stringify(message)
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
          .map(tag)
        current.splice(0, current.length, ...earlier, ...current)
      }
      restore(steering, pending.steering, tagSteering)
      restore(followUps, pending.followUp, tagFollowUp)
    },
    pending: () => ({ steering: steering.length, followUp: followUps.length }),
  }
}
