// What a turn's companions made reaches the page by reads that answer in any order (src/story-wire.ts `makeMedia`,
// `watchBackground`): the page ends on what the server has, never on an answer older than what it shows.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Making } from "@effect-tavern/runtime/src/library.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
import { TURN_END_FRAME } from "@effect-tavern/runtime/src/sse.ts"
import { registry } from "../src/atom.ts"
import { mediaFailures, stories } from "../src/library.ts"
import { makeMedia, removeMedia, watchBackground } from "../src/story-wire.ts"
import { contentRead, log } from "../src/turn-state.ts"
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

const listed = (contentRevision: number, jobs: readonly Making[] = []) => ({
  current: story,
  stories: [{ ...storyRow(1, "lamp"), making: jobs, contentRevision }],
})
const turnEnd = (event?: object) =>
  new Response(`${event ? `event: change\ndata: ${JSON.stringify(event)}\n\n` : ""}${TURN_END_FRAME}`, {
    headers: { "content-type": "text/event-stream" },
  })
/** A server at `content`, whose reads of the story answer when the test says, with what stood as each was asked. */
const serve = (stands: TimelineNode, content: number) => {
  const server = { stands, content, asked: [] as string[], reads: [] as (() => void)[], posts: [] as unknown[] }
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(
      String(input instanceof Request ? input.url : input),
      "http://client.test",
    )
    if (pathname.endsWith("/stories")) return Response.json(listed(server.content))
    if (init?.method === "POST") {
      server.posts.push(JSON.parse(init.body as string))
      server.stands = drawn(NEW)
      server.content++
      return turnEnd({ kind: "change", head: node, node: server.stands, revision: "r1" })
    }
    server.asked.push(searchParams.get("since") ?? "all")
    const since = Number(searchParams.get("since"))
    const answer = {
      nodes: server.content > since ? [server.stands] : [],
      head: node,
      revision: "r1",
      contentRevision: server.content,
      empty: {},
    }
    return new Promise<Response>((resolve) => server.reads.push(() => resolve(Response.json(answer))))
  }) as typeof fetch
  registry.set(contentRead, { story, at: content })
  registry.set(stories, listed(content))
  registry.set(log, L.of({ nodes: [stands], head: node }))
  return server
}

test("a read begun before a redraw and answered after it does not put the old picture back", async () => {
  const server = serve(drawn(OLD), 10)
  const unwatch = watchBackground()
  server.content = 11
  registry.set(stories, listed(11)) // something was written: the log is behind
  await until(() => server.reads.length === 1, "what was written since is read")
  assert.deepEqual(server.asked, ["10"])
  const again = makeMedia(story, node, "companion:illustrator", "lamp")
  await until(() => server.reads.length === 2, "the redraw is read for what it made")
  server.reads[1]()
  await until(() => shown() === url(NEW), "the new picture is there")
  server.reads[0]()
  await again
  assert.equal(registry.get(contentRead)?.at, 12)
  server.content = 13
  registry.set(stories, listed(13)) // read once the older answer has been dealt with
  await until(() => server.reads.length === 3, "the next write is read")
  assert.equal(shown(), url(NEW), "the older answer was put aside")
  assert.deepEqual(server.asked, ["10", "10", "12"])
  server.reads[2]()
  unwatch()
})

test("a node written here while its read was out is read again, from where the log stood", async () => {
  const server = serve(drawn(OLD), 10)
  const unwatch = watchBackground()
  server.stands = drawn(NEW)
  server.content = 11
  registry.set(stories, listed(11))
  await until(() => server.reads.length === 1, "the first read")
  const edited = { ...drawn(OLD), prose: "江风转冷。" } // an edit lands here while the read is out
  registry.set(log, L.apply(registry.get(log), { head: node, node: edited }))
  server.reads[0]()
  await until(() => server.reads.length === 2, "an answer that ran beside it is asked for again")
  assert.equal(registry.get(log).nodes.get(node)?.prose, "江风转冷。", "and puts nothing back")
  assert.deepEqual(server.asked, ["10", "10"])
  server.reads[1]()
  await until(() => shown() === url(NEW), "the second is taken")
  assert.equal(registry.get(contentRead)?.at, 11)
  unwatch()
})

test("a companion done between two listings is read, though neither listing named it at work", async () => {
  const server = serve(drawn(OLD), 10)
  const unwatch = watchBackground()
  registry.set(stories, listed(10)) // one that has not moved reads nothing
  server.stands = drawn(NEW)
  server.content = 13
  registry.set(stories, listed(13))
  await until(() => server.reads.length > 0, "it is read")
  assert.deepEqual(server.asked, ["10"])
  server.reads[0]()
  await until(() => shown() === url(NEW), "and shown")
  unwatch()
})

test("a whole read that lands late leaves the log behind, and what it missed is read again", async () => {
  const server = serve(drawn(NEW), 12)
  const unwatch = watchBackground()
  // the snapshot of before the picture lands over the log that has it
  registry.set(log, L.of({ nodes: [drawn(OLD)], head: node }))
  registry.set(contentRead, { story, at: 9 })
  await until(() => server.reads.length === 1, "the listing is ahead of it")
  assert.deepEqual(server.asked, ["9"])
  server.reads[0]()
  await until(() => shown() === url(NEW), "the picture is back")
  unwatch()
})

test("an item is taken off by its name, and a failed run is the listing's to say", async () => {
  const server = serve(drawn(OLD), 10)
  const gone = removeMedia(story, node, "lamp")
  await until(() => server.reads.length === 1, "the turn is read once it is gone")
  assert.deepEqual(server.posts, [{ kind: "removeMedia", node, itemId: "lamp" }])
  server.reads[0]()
  await gone
  const about = { node, agent: "companion:illustrator" }
  const failure = { ...about, at: 1, failure: { code: "upstream", message: "busy" } }
  let recorded = true
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST")
      return new Response(`event: error\ndata: ${JSON.stringify({ kind: "error", message: "busy" })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    const { current, stories: rows } = listed(11)
    return Response.json({
      current,
      stories: rows.map((r) => ({ ...r, ...(recorded && { mediaFailures: [failure] }) })),
    })
  }) as typeof fetch
  await makeMedia(story, node, about.agent) // said on the turn, so nobody is told twice
  assert.deepEqual(registry.get(mediaFailures), [failure])
  recorded = false
  await assert.rejects(makeMedia(story, node, about.agent), /busy/)
})
