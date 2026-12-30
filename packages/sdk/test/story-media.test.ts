// A story's pictures and sound through @effect-tavern/sdk/story: made by the companions that ship, on the host's own
// tools, by themselves once mounted or by a command; given up a turn, a role or an item at a time, here or on a tavern.
import { test, vi } from "vite-plus/test"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { tavern, TavernError } from "@effect-tavern/sdk"
import {
  createStorySession,
  type CardInput,
  type LocalStory,
  type MediaStop,
  type MediaTool,
  type SessionCommand,
  type StoryEvent,
  type StorySession,
} from "@effect-tavern/sdk/story"
import { createStorySession as createStorySessionEffect } from "@effect-tavern/sdk/story/effect"
import { pageOf } from "./consumers/view-media.ts"
import { frame, localModel } from "./support.ts"

const ILLUSTRATOR = "companion:illustrator"
const VOICE = "companion:voice"

const card = {
  id: "pier",
  title: "The Pier",
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  pipeline: { lookup: false, narrate: false, polish: false, record: false, theater: false, dream: false },
} satisfies CardInput

/** A model that calls the tool it is given that makes something, then commits what the tool's answer names. */
const { model: maker } = localModel(({ messages, tools = [] }) => {
  const wire = tools.map((t) => t.function.name).find((n) => n.startsWith("mcp__"))!
  if (!messages.some((m) => m.role === "tool")) return { call: wire, input: { subject: "lamp" } }
  const one = { mediaRef: "media:1", label: "A lamp" }
  return { commit: wire.endsWith("paint") ? { illustrations: [{ ...one, afterParagraph: 1 }] } : { audio: [one] } }
})

/** A host's two tools: each call stores one object, a new one each time, once `hold` lets it. */
const studio = (hold: () => Promise<void> = async () => {}) => {
  const started: string[] = []
  const aborted: string[] = []
  let count = 0
  const tool = (name: string, kind: "image" | "audio"): MediaTool => ({
    name,
    description: `Make ${kind}.`,
    input: { type: "object", properties: { subject: { type: "string" } }, required: ["subject"] },
    call: async (_input, { signal }) => {
      started.push(name)
      signal.addEventListener("abort", () => aborted.push(name))
      await hold()
      const [ext, mime] = kind === "image" ? ["png", "image/png"] : ["mp3", "audio/mpeg"]
      return { media: [{ hash: `${name}-${++count}`, ext, mime, kind }] }
    },
  })
  const [paint, speak] = [tool("paint", "image"), tool("speak", "audio")]
  const mediaTools = { [ILLUSTRATOR]: [paint], [VOICE]: [speak] } satisfies LocalStory["mediaTools"]
  return { mediaTools, started, aborted }
}

const run = async (session: StorySession, command: SessionCommand) => {
  const out: StoryEvent[] = []
  for await (const e of session.execute(command)) out.push(e)
  return out
}
const faults = (events: readonly StoryEvent[]) =>
  events.flatMap((e) => (e.kind === "error" ? [{ code: e.code, message: e.message }] : []))
const headMedia = async (session: StorySession) => (await session.timeline()).nodes.at(-1)!.media
const line = { kind: "advance", prose: "A lamp swings over the water." } as const

test("the companions that ship make a turn's media on the host's tools: asked, or by themselves once mounted", async () => {
  const { mediaTools } = studio()
  const asked = await createStorySession({ card, model: maker, mediaTools })
  try {
    await run(asked, line)
    assert.equal(await headMedia(asked), undefined, "nobody mounted, nothing made")
    assert.deepEqual(faults(await run(asked, { kind: "media", agent: ILLUSTRATOR })), [])
    const [picture] = (await headMedia(asked))!.illustrations!
    assert.ok("itemId" in picture)
    assert.deepEqual([picture.agent, picture.label, picture.url], [ILLUSTRATOR, "A lamp", "/__media/paint-1.png"])
    // made again in its place, then taken off
    await run(asked, { kind: "media", item: picture.itemId })
    const [again] = (await headMedia(asked))!.illustrations!
    assert.ok("itemId" in again)
    assert.deepEqual([again.itemId, again.hash], [picture.itemId, "paint-2"])
    await run(asked, { kind: "removeMedia", itemId: picture.itemId })
    assert.equal((await headMedia(asked))?.illustrations, undefined)
  } finally {
    await asked.close()
  }

  const mounted = await createStorySession({ card, model: maker, mediaTools, mediaAgents: [VOICE] })
  try {
    await run(mounted, line)
    await vi.waitFor(async () => assert.equal((await headMedia(mounted))?.audio?.length, 1))
    assert.equal((await headMedia(mounted))?.illustrations, undefined, "the other companion is not mounted")
  } finally {
    await mounted.close()
  }
})

test("with no media tools a media command says so, a mounted role stays quiet, and a wrong mount is refused", async () => {
  const session = await createStorySession({ card, model: maker, mediaAgents: [ILLUSTRATOR] })
  try {
    assert.deepEqual(faults(await run(session, line)), [])
    for (const command of [{ kind: "media" }, { kind: "media", agent: VOICE }] as const) {
      const [fault, ...more] = faults(await run(session, command))
      assert.deepEqual([fault.code, more], ["no-media-tools", []])
      assert.match(fault.message, /mediaTools/)
    }
    // a role that makes none is refused as itself
    assert.match(
      faults(await run(session, { kind: "media", agent: "builtin:narrator" }))[0].message,
      /builtin:narrator makes no media/,
    )
  } finally {
    await session.close()
  }
  // the tools of one role are not another's
  const { mediaTools } = studio()
  const half = await createStorySession({
    card,
    model: maker,
    mediaTools: { [VOICE]: mediaTools[VOICE] },
  })
  try {
    await run(half, line)
    assert.equal(faults(await run(half, { kind: "media", agent: ILLUSTRATOR }))[0].code, "no-media-tools")
    assert.deepEqual(faults(await run(half, { kind: "media" })), [])
    assert.equal((await headMedia(half))?.audio?.length, 1)
  } finally {
    await half.close()
  }
  for (const id of ["companion:painter", "builtin:narrator"])
    await assert.rejects(
      createStorySession({ card, mediaAgents: [id] }),
      (e: unknown) => e instanceof TavernError && e.message === `${id} makes no media`,
    )
})

test("stop gives up a turn's media by turn, by role and by item, and leaves what the turn holds", async () => {
  let gate = Promise.withResolvers<void>()
  gate.resolve()
  const { mediaTools, started, aborted } = studio(() => gate.promise)
  const session = await createStorySession({ card, model: maker, mediaTools })
  try {
    await run(session, line)
    await run(session, { kind: "media" })
    const node = (await session.timeline()).head!
    const before = await headMedia(session)
    const [picture] = before!.illustrations!
    assert.ok("itemId" in picture)
    gate = Promise.withResolvers()

    started.length = 0
    const one = run(session, { kind: "media", item: picture.itemId })
    await vi.waitFor(() => assert.deepEqual(started, ["paint"]))
    assert.equal(await session.stop(), null, "a turn's stop reaches no media")
    assert.equal(await session.stop({ node, item: "elsewhere" }), null)
    assert.equal(await session.stop({ node, agent: VOICE }), null)
    assert.equal(await session.stop({ node, item: picture.itemId }), "halted")
    assert.deepEqual(faults(await one), [])
    await vi.waitFor(() => assert.deepEqual(aborted, ["paint"]))

    started.length = 0
    const both = run(session, { kind: "media" })
    await vi.waitFor(() => assert.deepEqual(started.toSorted(), ["paint", "speak"]))
    assert.equal(await session.stop({ node, agent: VOICE }), "halted")
    await vi.waitFor(() => assert.deepEqual(aborted, ["paint", "speak"]))
    assert.equal(await session.stop({ node }), "halted")
    assert.equal(await session.stop({ node }), null)
    assert.deepEqual(faults(await both), [])
    await vi.waitFor(() => assert.deepEqual(aborted, ["paint", "speak", "paint"]))
    assert.deepEqual(await headMedia(session), before)
  } finally {
    gate.resolve()
    await session.close()
  }
})

test("a tavern's story is asked for the same stops over its route, on both faces", async () => {
  const urls: string[] = []
  const at = tavern("http://tavern.test", {
    fetch: async (url, init) => {
      urls.push(`${init.method} ${url.replace("http://tavern.test/api", "")}`)
      return Response.json({ stopped: "halted" })
    },
  })
  const targets: (string | MediaStop | undefined)[] = [
    undefined,
    "run 1",
    { node: 0 },
    { node: 3, agent: "card:pier:sketcher", item: undefined },
    { node: 3, item: "ab12" },
  ]
  const wanted = [
    "POST /stop",
    "POST /stop?runId=run+1",
    "POST /stop?node=0",
    "POST /stop?node=3&agent=card%3Apier%3Asketcher",
    "POST /stop?node=3&item=ab12",
  ]
  const session = await createStorySession({ tavern: at, story: 7 })
  for (const target of targets) assert.equal(await session.stop(target), "halted")
  assert.deepEqual(urls.splice(0), wanted)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const effectful = yield* createStorySessionEffect({ tavern: at, story: 7 })
        const stopped = yield* Effect.forEach(targets, effectful.stop)
        assert.ok(stopped.every((s) => s === "halted"))
      }),
    ),
  )
  assert.deepEqual(urls, wanted)
})

test("a page draws a story's made media as it lands, is made again and is taken off, one turn amended at a time", async () => {
  const { mediaTools } = studio()
  const session = await createStorySession({ card, model: maker, mediaTools })
  try {
    await run(session, line)
    await run(session, { kind: "advance", prose: "The boat puts in." })
    const page = await pageOf(
      session,
      {
        id: "page",
        surface: "stream",
        history: "all",
        html: "<div></div>",
        script: `
          tavern.on("history:delta", (d) => {
            for (const t of d.amended) {
              const [picture] = t.illustrations
              tavern.fill([t.id, picture ? picture.src : "none", ...t.audio.map((a) => a.src)].join(" "))
              if (picture) tavern.lightbox(picture.agent, picture.itemId)
            }
          })
        `,
      },
      (path) => `https://app.test${path}`,
    )
    const { element, load } = frame(page.document)
    const fills: string[] = []
    const opened: string[] = []
    const mounted = page.mount(element, { fill: (t) => fills.push(t), open: ({ src }) => opened.push(src) })
    load()
    const node = (await session.timeline()).head!
    const told = async (want: string) => {
      await mounted.redraw()
      await vi.waitFor(() => assert.deepEqual(fills.splice(0), [want]))
    }
    await run(session, { kind: "media", agent: ILLUSTRATOR })
    await told(`${node} https://app.test/__media/paint-1.png`)
    await run(session, { kind: "media", agent: VOICE })
    await told(`${node} https://app.test/__media/paint-1.png https://app.test/__media/speak-2.mp3`)
    const [picture] = (await headMedia(session))!.illustrations!
    assert.ok("itemId" in picture)
    await run(session, { kind: "media", item: picture.itemId })
    await told(`${node} https://app.test/__media/paint-3.png https://app.test/__media/speak-2.mp3`)
    await run(session, { kind: "removeMedia", itemId: picture.itemId })
    await told(`${node} none https://app.test/__media/speak-2.mp3`)
    await vi.waitFor(() =>
      assert.deepEqual(
        opened,
        ["paint-1", "paint-1", "paint-3"].map((n) => `https://app.test/__media/${n}.png`),
      ),
    )
    mounted.close()
  } finally {
    await session.close()
  }
})
