// What a turn's companions made reaches the page by reads that answer in any order (src/story-wire.ts `makeMedia`,
// `watchMaking`): the page ends on what the server has, never on an answer older than what it shows.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Making } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import { registry } from "../src/atom.ts"
import { making, stories } from "../src/library.ts"
import { makeMedia, watchMaking } from "../src/story-wire.ts"
import { log } from "../src/turn-state.ts"
import { timelineNode } from "./fixtures.ts"
import { storyRow } from "./media-fixtures.ts"

const story = StoryId.make(1)
const node = NodeId.make(1)
const OLD = ObjectId.make("a".repeat(64))
const NEW = ObjectId.make("b".repeat(64))
const drawn = (hash: ObjectId): TimelineNode => ({
  ...timelineNode(1, null, "江风。"),
  media: {
    illustrations: [
      {
        itemId: "lamp",
        agent: "companion:illustrator",
        hash,
        url: url(hash),
        afterParagraph: 1,
      },
    ],
  },
})
const url = (hash: ObjectId) => `/__media/${hash}.png`
const shown = () => {
  const [picture] = registry.get(log).nodes.get(node)?.media?.illustrations ?? []
  return picture && "url" in picture ? picture.url : undefined
}
/** The page's own work runs until `ok`, or the test says what never came. */
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 500 && !ok(); i++) await new Promise((resolve) => setImmediate(resolve))
  assert.ok(ok(), what)
}

test("a read begun before a redraw and answered after it does not put the old picture back", async () => {
  let stands = drawn(OLD)
  const reads: (() => void)[] = []
  const listed = (jobs: readonly Making[]) => ({ current: story, stories: [{ ...storyRow(1, "lamp"), making: jobs }] })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input instanceof Request ? input.url : input), "http://client.test")
    if (pathname.endsWith("/stories")) return Response.json(listed([]))
    if (init?.method === "POST") {
      stands = drawn(NEW)
      const change = { kind: "change", head: node, node: stands, revision: "r2" }
      return new Response(`event: change\ndata: ${JSON.stringify(change)}\n\n${TURN_END_FRAME}`, {
        headers: { "content-type": "text/event-stream" },
      })
    }
    // what the server has as it is asked, answered when the test says
    const answer = { nodes: [stands], head: node, revision: "r1", empty: {} }
    return new Promise<Response>((resolve) => reads.push(() => resolve(Response.json(answer))))
  }) as typeof fetch

  const job: Making = { node, agent: "companion:illustrator", item: "lamp" }
  registry.set(stories, listed([job]))
  registry.set(log, L.of({ nodes: [stands], head: node }))
  const unwatch = watchMaking()
  assert.deepEqual(registry.get(making), [job])
  registry.set(stories, listed([])) // called off: its node is read
  await until(() => reads.length === 1, "the node is read")
  const again = makeMedia(story, node, "companion:illustrator", "lamp")
  await until(() => reads.length === 2, "the redraw is read for what it made")
  reads[1]()
  await until(() => shown() === url(NEW), "the new picture is there")
  reads[0]()
  await until(() => reads.length === 3, "an answer from before it is asked for again")
  assert.equal(shown(), url(NEW), "and puts nothing back")
  reads[2]()
  await again
  assert.equal(shown(), url(NEW))
  unwatch()
})
