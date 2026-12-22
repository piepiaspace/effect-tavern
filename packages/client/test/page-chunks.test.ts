import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { registry } from "../src/atom.ts"
import { tabs } from "../src/tab-state.ts"
import { pageCode } from "../src/pages.ts"
import { chunks } from "../src/page-chunks.ts"

test("restoring calls waits for the chat reader behind them too", async () => {
  const page = { calls: NodeId.make(1) }
  registry.set(tabs, {
    active: 0,
    list: [{ id: 0, card: null, story: null, chat: StoryId.make(1), page, under: ["chat"] }],
  })
  const chat = Promise.withResolvers<void>()
  const loaded: string[] = []
  chunks.chat = { preload: () => chat.promise.then(() => loaded.push("chat")) }
  chunks.calls = { preload: async () => loaded.push("calls") }
  const ready = pageCode.ready().then(() => loaded.push("ready"))
  chat.resolve()
  await ready
  assert.deepEqual(loaded, ["calls", "chat", "ready"])
})
