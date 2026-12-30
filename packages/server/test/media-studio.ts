// A story whose companions make media on a real store with a real outside server: what the tests of them stand on
// (media-companions.test.ts, media-scope.test.ts).
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { fake, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { ExternalMcpId, type NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { hashBytes } from "@effect-tavern/runtime/src/storage.ts"
import { mcpDouble } from "@effect-tavern/runtime/support/mcp-double.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "@effect-tavern/runtime/support/sandbox.ts"
import { vi } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { call } from "./chat-driver.ts"
import { collect } from "./helpers.ts"

export const ILLUSTRATOR = "companion:illustrator"
export const VOICE = "companion:voice"
export const studio = ExternalMcpId.make("studio")
export const PAINT = "mcp__studio__paint"
export const SPEAK = "mcp__studio__speak"
export const grant = (...tools: string[]) => ({ externalMcp: [{ serverId: studio, tools }] })
export const PROSE = "The gate stands open.\n\nA lamp swings over the water."
export const card: Card = {
  ...chat,
  pipeline: {
    lookup: false,
    narrate: true,
    polish: false,
    theater: false,
    record: false,
    offstage: true,
    dream: false,
  },
}
export const drawn = (subject: string) => hashBytes(new TextEncoder().encode(subject))
export const sees = (o: FakeCall, tool: string) => !!o.tools?.some((t) => t.name === tool)
export const said = (o: FakeCall) => JSON.stringify(o.prompt)
/** Whether a tool has answered in this run yet: the task itself speaks of `media:1`. */
export const made = (o: FakeCall) => o.prompt.some((m) => m.role === "tool")
export const commits = (value: unknown, id = "commit") => call("commit", value, id)

/** A story one turn past its opening. `script` answers each call a companion makes, in order; `hold` keeps the server's
 *  answer to a tool back until it is let go. */
export const staged = async (
  file: string,
  script: (o: FakeCall, n: number) => FakeReply,
  {
    grants = { [ILLUSTRATOR]: ["paint"] },
    mounted = Object.keys(grants),
    held = false,
    pause,
    of = card,
    narrate = () => ({ text: PROSE }),
  }: {
    grants?: Record<string, readonly string[]>
    /** The roles the player has make media by themselves on the card; unsaid, every one granted a tool. */
    mounted?: readonly string[]
    held?: boolean
    /** What every answer of a tool waits for besides. */
    pause?: () => Promise<void>
    of?: Card
    narrate?: (o: FakeCall) => FakeReply
  } = {},
) => {
  const gate = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  if (!held) gate.resolve()
  const tool = (name: string, title: string, type: "image" | "audio", mimeType: string) => ({
    name,
    title,
    call: async (args: Record<string, unknown>) => {
      reached.resolve()
      await gate.promise
      await pause?.()
      return {
        content: (args["subjects"] as string[]).map((subject) => ({ type, mimeType, data: btoa(subject) })),
      }
    },
  })
  const remote = mcpDouble({
    tools: [tool("paint", "Paint a scene", "image", "image/png"), tool("speak", "Speak a line", "audio", "audio/mpeg")],
  })
  const data = open(file)
  const db = new Database(data.file)
  const media = memoryMediaCas()
  const asked: FakeCall[] = []
  const faults: unknown[] = []
  const model = fake((o) => {
    if (!sees(o, PAINT) && !sees(o, SPEAK)) return narrate(o)
    const n = asked.push(o)
    try {
      return script(o, n)
    } catch (e) {
      faults.push(e) // the run would only fail of it
      throw e
    }
  })
  const lib = library({
    data,
    media,
    model: () => model,
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  await lib.externalMcp.put(studio, { url: remote.url, name: "Studio" })
  lib.cards.install(of, { via: "file" })
  for (const [id, tools] of Object.entries(grants)) lib.agents.set(id, grant(...tools))
  lib.locals.write(of.id, { mediaAgents: mounted })
  const story = lib.stories.create(of.id)
  await collect(lib.submit(story, { kind: "greet" }))
  const turn = async (text: string) => {
    const events = await collect(lib.submit(story, { kind: "advance", input: { text } }))
    assert.deepEqual(
      events.filter((e) => e.kind === "error"),
      [],
    )
    return lib.session(story).log.head!
  }
  const making = () => lib.stories.list()[0].making
  return {
    lib,
    data,
    db,
    story,
    remote,
    asked,
    faults,
    media,
    turn,
    making,
    settled: async () => {
      await vi.waitFor(() => assert.equal(making(), undefined))
      if (faults.length) throw faults[0]
    },
    reached: reached.promise,
    letGo: gate.resolve,
    node: (id: NodeId) => lib.session(story).log.nodes.get(id)!,
    /** What a turn's companions made for it, picture by picture. */
    pictures: (id: NodeId) => lib.session(story).log.nodes.get(id)?.generatedMedia?.illustrations ?? [],
    shown: (id: NodeId) =>
      lib
        .session(story)
        .timeline()
        .nodes.find((n) => n.id === id)!.media,
    /** A turn's prose as the reader reads it. */
    told: (id: NodeId) =>
      lib
        .session(story)
        .timeline()
        .nodes.find((n) => n.id === id)!.prose,
    stored: (id: NodeId) =>
      (db.query("select json from node where story=? and id=?").values(story, id) as [string][])[0][0],
    edges: (id: NodeId) =>
      (db.query("select hash from node_media where node=? order by hash").values(id) as [string][]).flat(),
    leases: () => db.query("select lease from media_stage").values(),
    blobs: () => (db.query("select hash from media_blob order by hash").values() as [string][]).flat(),
    end: async () => {
      gate.resolve()
      await Effect.runPromise(lib.close)
      db.close()
      data.close()
      await remote.kill()
    },
  }
}

/** One lamp, painted once. */
export const paintsOnce = (o: FakeCall): FakeReply =>
  made(o)
    ? commits({ illustrations: [{ mediaRef: "media:1", afterParagraph: 1 }] })
    : call(PAINT, { subjects: ["lamp"] }, "paint")
