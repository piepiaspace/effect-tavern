// The pages whose code loads apart (#226): each lazily loaded page by its kind, the wait for the current page's code
// (pages.ts `pageCode.ready`), the warm-up after first paint, and the hold that keeps the page on the stage until the
// next one's code has landed. App.tsx mounts them.
import { createMemo, lazy } from "solid-js"
import { registry } from "./atom.ts"
import { pageCode } from "./pages.ts"
import { kindOf } from "./stage-sync.ts"
import { activeOf, conversationOf, tabs, type Page } from "./tab-state.ts"

export const CardPage = lazy(() => import("./card.tsx"), { export: "CardPage" })
export const Inspect = lazy(() => import("./inspector.tsx"), { export: "Inspect" })
export const PromptTreePage = lazy(() => import("./prompt-tree.tsx"), { export: "PromptTreePage" })
export const Settings = lazy(() => import("./settings.tsx"), { export: "Settings" })
export const ManuscriptPage = lazy(() => import("./workshop.tsx"), { export: "ManuscriptPage" })
export const Workshop = lazy(() => import("./workshop-shelf.tsx"), { export: "Workshop" })
export const Timeline = lazy(() => import("./timeline.tsx"), { export: "Timeline" })
export const ChatPage = lazy(() => import("./chat-reader.tsx"), { export: "ChatPage" })
export const ChatCalls = lazy(() => import("./chat-inspect.tsx"), { export: "ChatCalls" })
/** Each lazily loaded page's code, by the page's kind. */
export const chunks: Partial<Record<string, { preload: () => Promise<unknown> }>> = {
  card: CardPage,
  inspect: Inspect,
  "prompt-tree": PromptTreePage,
  settings: Settings,
  manuscript: ManuscriptPage,
  workshop: Workshop,
  timeline: Timeline,
  chat: ChatPage,
  calls: ChatCalls,
}
type Chunk = { preload: () => Promise<unknown> }
const landed = new WeakSet<Chunk>()
const inflight = new WeakMap<Chunk, Promise<void>>()
/** A page's code on its way, nothing when it is here. One that fails is LazyPage's to show: this only ends the wait
 *  (and is never an unhandled rejection). */
const loading = (p: Page): Promise<void> | undefined => {
  const chunk = chunks[kindOf(p)]
  if (!chunk || landed.has(chunk)) return undefined
  const active = inflight.get(chunk)
  if (active) return active
  const next = chunk.preload().then(
    () => {
      landed.add(chunk)
      inflight.delete(chunk)
    },
    () => {
      inflight.delete(chunk)
    },
  )
  inflight.set(chunk, next)
  return next
}
pageCode.preload = async (page: Page, withChat = false) => {
  await Promise.all([loading(page), withChat && page !== "chat" && loading("chat")])
}
pageCode.ready = async () => {
  const tab = activeOf(registry.get(tabs))
  // App keeps the chat reader under its overlays in the same loading boundary.
  await pageCode.preload(tab.page, conversationOf(tab) !== null)
}
export const preloadPages = () =>
  Promise.all(Object.keys(chunks).map((k) => Promise.resolve(loading(k as Page)))).then(() => {})
/** Holds the current page until a lazy page's chunk lands (#226); a cold start has waited for it
 *  (pages.ts `boot`), so the first page is drawn at once, one whose code failed to load under LazyPage. */
export const drawnPage = (asked: () => Page) => {
  let first = true
  return createMemo((): Page | Promise<Page> => {
    const p = asked()
    const start = first
    first = false
    const load = loading(p)
    return !load || start ? p : load.then(() => p)
  })
}
