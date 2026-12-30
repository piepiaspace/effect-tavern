// What runs away from the page in view is known by the listings alone: while any story or conversation is at work they are
// read again, and a turn whose media companion is done is read for what it made.
import { registry } from "./atom.ts"
import { chatRows, fetchChats } from "./chat-rows.ts"
import { isRunning, stories } from "./library.ts"
import { watchMaking } from "./story-wire.ts"
import { fetchStories } from "./wire.ts"

const poll = () => {
  if (document.visibilityState !== "visible") return
  if (registry.get(stories)?.stories.some(isRunning)) fetchStories().catch(() => {}) // the dots stay until a read succeeds
  if (registry.get(chatRows).some((r) => r.busy)) fetchChats().catch(() => {}) // a conversation running elsewhere
}

export const watchRunning = (): (() => void) => {
  const unwatch = watchMaking()
  const id = setInterval(poll, 5000)
  document.addEventListener("visibilitychange", poll)
  return () => {
    unwatch()
    clearInterval(id)
    document.removeEventListener("visibilitychange", poll)
  }
}
