import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
// A story opened over another (src/reading.ts on the live wire) lands whole: its name, its card and its timeline in one
// step, whichever of its reads is back first. A card's views drawn over the last story's head mount for nothing, and
// their scripts run twice.
import { reading } from "../src/reading.ts"
import { card } from "../src/card-view.ts"
import { composition, updateComposition } from "../src/composition.ts"
import { log } from "../src/turn-state.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"
import { turn } from "../src/turn.ts"
import { makeCardView, makeStoryRow, timelineNode } from "./fixtures.ts"

const rows = [
  makeStoryRow({ id: StoryId.make(1), card: CardId.make("ferry") }),
  makeStoryRow({ id: StoryId.make(2), card: CardId.make("inn") }),
]
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

for (const late of ["/api/nodes", "/api/card"])
  test(`the story before stays whole until the next one is: ${late} last`, async () => {
    const held = Promise.withResolvers<void>()
    const asked: string[] = []
    const served = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      asked.push(`${url} ${new Headers(init?.headers).get("x-tavern-story")}`)
      if (url === late) await held.promise
      if (url === "/api/stories/2") return json({ current: 2, stories: rows })
      if (url === "/api/nodes") return json({ nodes: [timelineNode(20, null, "the inn")], head: 20 })
      if (url === "/api/card") return json(makeCardView({ id: CardId.make("inn") }))
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    reading.deactivate()
    registry.set(stories, { current: StoryId.make(1), stories: rows })
    registry.set(log, L.of({ nodes: [timelineNode(10, null, "the ferry")], head: NodeId.make(10) }))
    registry.set(card, makeCardView({ id: CardId.make("ferry") }))
    const now = () => [registry.get(stories)?.current, registry.get(log).head, registry.get(card)?.id].join(" ")
    assert.equal(now(), "1 10 ferry")
    const seen = new Set<string>()
    const offs = [stories, log, card].map((atom) => registry.subscribe<unknown>(atom, () => seen.add(now())))
    try {
      const opened = reading.activate(StoryId.make(2))
      while (!asked.some((a) => a.startsWith("/api/card"))) await Promise.resolve()
      for (let i = 0; i < 50; i++) await Promise.resolve() // the read that is not held is back
      seen.add(now())
      updateComposition({ text: "for the inn" })
      turn.act() // would go to the ferry, still the story on the page
      assert.equal(registry.get(composition).text, "for the inn", "a line sent while the story opens stays in the box")
      assert.ok(!asked.some((a) => a.startsWith("/api null") || /^\/api \d/.test(a)), asked.join(", "))
      held.resolve()
      await opened
      assert.deepEqual([...seen], ["1 10 ferry", "2 20 inn"])
      assert.deepEqual(asked.slice(1, 3).sort(), ["/api/card 2", "/api/nodes 2"]) // both of the story being opened
    } finally {
      for (const off of offs) off()
      globalThis.fetch = served
      reading.deactivate()
    }
  })
