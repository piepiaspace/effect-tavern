// What a companion's run stands on and what it may write (#378 review): the scene as the run read it, one place for each
// item whatever its bytes, one writer for each place, and the roles the player mounted on the card or the story.
import assert from "node:assert/strict"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { ProductId, type NodeId } from "@effect-tavern/runtime/src/ids.ts"
import type { WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { readStage } from "@effect-tavern/runtime/support/script.ts"
import { test, vi } from "vite-plus/test"
import { call } from "./chat-driver.ts"
import { collect, withServer, withTempDir } from "./helpers.ts"
import {
  card,
  commits,
  drawn,
  ILLUSTRATOR,
  made,
  PAINT,
  paintsOnce,
  PROSE,
  said,
  sees,
  SPEAK,
  staged,
  VOICE,
} from "./media-studio.ts"

const { heading: _heading, ...plain } = card
const tidal: Card = {
  ...plain,
  greetings: [{ text: "The harbour, before dark." }],
  fiction: [],
  state: {
    schema: {
      type: "object",
      properties: { tide: { type: "integer" }, wreck: { type: "integer", "x-hidden": true } },
      required: ["tide", "wreck"],
    },
    initial: { tide: 1, wreck: 0 },
  },
  theaters: [{ id: ProductId.make("diary"), text: "A diary line.", trigger: "demand" }],
}
type Stage = Awaited<ReturnType<typeof staged>>
/** One command and every event of it; a failure is the test's to read. */
const send = (t: Stage, command: WireCommand) => collect(t.lib.submit(t.story, command))
const failures = (events: Awaited<ReturnType<typeof send>>) =>
  events.flatMap((e) => (e.kind === "error" ? [e.message] : []))
const set = (t: Stage, node: NodeId, path: string, value: number) =>
  send(t, { kind: "setField", node, patches: [{ op: "add", path, value }] })
const nothingLeft = (t: Stage) =>
  vi.waitFor(() => assert.deepEqual([t.leases(), t.blobs(), t.media.size()], [[], [], 0]))

test("a state changed under a run, on its own turn or an earlier one, discards what the player asked for before it", async () => {
  for (const where of ["turn", "ancestor"] as const)
    await withTempDir(`media-state-${where}-`, async (dir) => {
      const t = await staged(dir + "/db", paintsOnce, { held: true, of: tidal, mounted: [] })
      try {
        const first = await t.turn("Look up.")
        const second = await t.turn("Walk on.")
        const asked = send(t, { kind: "media", node: second, agent: ILLUSTRATOR })
        await t.reached
        assert.match(said(t.asked[0]), /tide\\*":1/)
        assert.deepEqual(failures(await set(t, where === "turn" ? second : first, "/tide", 7)), [])
        assert.equal(t.making(), undefined, `${where}: given up as the change lands`)
        t.letGo()
        await asked
        assert.equal(t.node(second).generatedMedia, undefined)
        await nothingLeft(t)
      } finally {
        await t.end()
      }
    })
})

test("a run the story began itself is begun again on the state as it now is", () =>
  withTempDir("media-state-auto-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, { held: true, of: tidal })
    try {
      const id = await t.turn("Look up.")
      await t.reached
      await set(t, id, "/tide", 7)
      assert.equal(t.making()?.length, 1)
      t.letGo()
      await t.settled()
      assert.match(said(t.asked[1]), /tide\\*":7/)
      assert.equal(t.pictures(id).length, 1)
      assert.deepEqual([t.edges(id), t.leases()], [[drawn("lamp")], []])
    } finally {
      await t.end()
    }
  }))

test("what a run was not shown costs it nothing: a hidden field, a theater, a later turn", () =>
  withTempDir("media-unrelated-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, {
      held: true,
      of: tidal,
      narrate: (o) => ({
        text: o.responseFormat?.type === "json" ? JSON.stringify({ diary: "The lamp again." }) : PROSE,
      }),
    })
    try {
      const id = await t.turn("Look up.")
      await t.reached
      await set(t, id, "/wreck", 3)
      const theater = await send(t, { kind: "runStage", node: id, stage: "theater", product: ProductId.make("diary") })
      assert.deepEqual(failures(theater), [])
      assert.deepEqual(Object.keys(t.node(id).theaters), ["diary"])
      const later = await t.turn("Walk on.")
      assert.ok(t.making()!.some((m) => m.node === id))
      t.letGo()
      await t.settled()
      assert.deepEqual([t.pictures(id).length, t.pictures(later).length], [1, 1])
      assert.equal(t.asked.length, 4, "each turn's run went through once")
    } finally {
      await t.end()
    }
  }))

test("an edit that is refused leaves the picture in the making alone", () =>
  withTempDir("media-refused-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, { held: true })
    try {
      const id = await t.turn("Look up.")
      await t.reached
      assert.equal(failures(await send(t, { kind: "edit", node: id, text: "" })).length, 1)
      assert.deepEqual(
        t.making()?.map((m) => m.node),
        [id],
      )
      t.letGo()
      await t.settled()
      assert.equal(t.asked.length, 2, "the one run, to its end")
      assert.equal(t.pictures(id).length, 1)
    } finally {
      await t.end()
    }
  }))

test("what stands on a turn stays through its record run again and a state changed by hand", () =>
  withTempDir("media-landed-", async (dir) => {
    let records = 0
    const t = await staged(dir + "/db", paintsOnce, {
      of: { ...tidal, pipeline: { ...tidal.pipeline, record: true } },
      narrate: (o) =>
        readStage(o).phase === "record"
          ? { text: JSON.stringify({ state: { tide: ++records + 1, wreck: 0 } }) }
          : { text: PROSE },
    })
    try {
      const id = await t.turn("Look up.")
      await t.settled()
      const stands = t.node(id).generatedMedia
      assert.equal(stands?.illustrations?.length, 1)
      assert.deepEqual(failures(await send(t, { kind: "runStage", node: id, stage: "record" })), [])
      assert.equal(records, 2, "the record ran again")
      await set(t, id, "/tide", 9)
      await t.settled()
      assert.deepEqual(t.node(id).generatedMedia, stands)
      assert.deepEqual([t.edges(id), t.asked.length], [[drawn("lamp")], 2])
    } finally {
      await t.end()
    }
  }))

/** Two pictures at once; asked for one again, the subject `again` names. */
const pair = (again: () => string) => (o: Parameters<typeof made>[0]) => {
  const one = /Make one picture anew/.test(said(o))
  if (!made(o)) return call(PAINT, { subjects: one ? [again()] : ["gate", "lamp"] }, "paint")
  const first = { mediaRef: "media:1", afterParagraph: 1 }
  return commits({ illustrations: one ? [first] : [first, { mediaRef: "media:2", afterParagraph: 2 }] })
}

test("two places with the same bytes are two items: one is made again or taken off, the other stands", () =>
  withTempDir("media-twins-", async (dir) => {
    let subject = "gate"
    const t = await staged(
      dir + "/db",
      pair(() => subject),
    )
    try {
      const id = await t.turn("Look up.")
      await t.settled()
      const [gate, lamp] = t.pictures(id).map((m) => m.itemId)
      const again = (item: string) => send(t, { kind: "media", node: id, agent: ILLUSTRATOR, item })
      const hashes = () => t.pictures(id).map((m) => [m.itemId, m.hash])
      await again(lamp)
      assert.deepEqual(hashes(), [
        [gate, drawn("gate")],
        [lamp, drawn("gate")],
      ])
      assert.deepEqual([t.edges(id), t.blobs()], [[drawn("gate")], [drawn("gate")]])

      subject = "moon"
      await again(lamp)
      assert.deepEqual(hashes(), [
        [gate, drawn("gate")],
        [lamp, drawn("moon")],
      ])

      assert.deepEqual(failures(await send(t, { kind: "removeMedia", node: id, itemId: gate })), [])
      assert.deepEqual(hashes(), [[lamp, drawn("moon")]])
      assert.deepEqual([t.edges(id), t.blobs()], [[drawn("moon")], [drawn("moon")]])
      await vi.waitFor(async () => assert.equal(await t.media.has(drawn("gate")), false))

      assert.equal(failures(await send(t, { kind: "removeMedia", node: id, itemId: gate })).length, 1)
      await send(t, { kind: "removeMedia", node: id, itemId: lamp })
      assert.equal("generatedMedia" in t.node(id), false)
      await nothingLeft(t)
    } finally {
      await t.end()
    }
  }))

test("what a turn from before its records shows in its text stays until the turn goes, whatever is made or taken off", () =>
  withTempDir("media-legacy-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce)
    try {
      const id = await t.turn("Look up.")
      await t.settled()
      const kept = (node: NodeId, hash: string) =>
        t.db.query("insert into legacy_node_media(story,node,hash) values (?,?,?)").run(t.story, node, hash)
      const old = drawn("an old lamp")
      await t.media.put(old, new TextEncoder().encode("an old lamp"))
      t.db.query("insert into media_blob values (?,'png','image/png',11,1)").run(old)
      kept(id, old)
      kept(id, drawn("lamp")) // its text names what its companion made as well
      const both = [drawn("lamp"), old].sort()

      const [item] = t.pictures(id)
      await send(t, { kind: "media", node: id, agent: ILLUSTRATOR, item: item.itemId })
      await send(t, { kind: "removeMedia", node: id, itemId: item.itemId })
      assert.deepEqual([t.edges(id), t.blobs()], [[], both])
      assert.deepEqual([await t.media.has(old), await t.media.has(drawn("lamp"))], [true, true])

      assert.deepEqual(failures(await send(t, { kind: "drop", node: id })), [])
      await nothingLeft(t)
    } finally {
      await t.end()
    }
  }))

test("one writer for each place: a role's whole work and any item of it wait for each other, two items do not", () =>
  withTempDir("media-mutex-", async (dir) => {
    let gate = Promise.withResolvers<void>()
    gate.resolve()
    const close = () => (gate = Promise.withResolvers<void>())
    const t = await staged(
      dir + "/db",
      (o) => {
        if (sees(o, SPEAK))
          return made(o) ? commits({ audio: [{ mediaRef: "media:1" }] }) : call(SPEAK, { subjects: ["line"] }, "speak")
        return pair(() => `again-${t.asked.length}`)(o)
      },
      { grants: { [ILLUSTRATOR]: ["paint"], [VOICE]: ["speak"] }, mounted: [ILLUSTRATOR], pause: () => gate.promise },
    )
    try {
      const id = await t.turn("Look up.")
      await t.settled()
      const items = () => t.pictures(id).map((m) => m.itemId)
      const [a, b] = items()
      const ask = (node: NodeId, item?: string, agent = ILLUSTRATOR) =>
        send(t, { kind: "media", node, agent, ...(item !== undefined && { item }) })
      const busy = (node: NodeId, item?: string) =>
        assert.throws(() => t.lib.submit(t.story, { kind: "media", node, agent: ILLUSTRATOR, ...(item && { item }) }), {
          code: "busy",
        })
      const jobs = () => t.making()?.map((m) => m.item)

      close()
      const both = [ask(id, a), ask(id, b)]
      assert.deepEqual(jobs(), [a, b])
      busy(id, a)
      busy(id)
      const voice = ask(id, undefined, VOICE)
      assert.deepEqual(jobs(), [a, b, undefined], "another role's place is its own")
      gate.resolve()
      await Promise.all([...both, voice])
      assert.deepEqual(items(), [a, b])

      close()
      const whole = ask(id)
      busy(id)
      busy(id, a)
      gate.resolve()
      await whole

      close()
      const next = await t.turn("Walk on.")
      assert.deepEqual(
        t.making()?.map((m) => [m.node, m.agent]),
        [[next, ILLUSTRATOR]],
      )
      busy(next)
      const elsewhere = ask(id, items()[0])
      assert.equal(t.making()?.length, 2, "another turn's place is its own")
      gate.resolve()
      await elsewhere
      await t.settled()
    } finally {
      gate.resolve()
      await t.end()
    }
  }))

test("a companion makes media by itself only where the player mounted it: the card's roles, or the story's own", () =>
  withTempDir("media-mounts-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, { mounted: [] })
    try {
      const effective = () => t.lib.storyView(t.story).mediaAgents
      const runs = async () => {
        const id = await t.turn("Look up.")
        await t.settled()
        return t.pictures(id).length
      }
      assert.deepEqual(effective(), [])
      assert.equal(await runs(), 0, "a model and a tool are not a mount")
      const last = t.lib.session(t.story).log.head!
      await send(t, { kind: "media", node: last, agent: ILLUSTRATOR })
      assert.equal(t.pictures(last).length, 1, "asked for, it needs none")

      t.lib.locals.write(card.id, { mediaAgents: [ILLUSTRATOR] })
      assert.deepEqual([effective(), await runs()], [[ILLUSTRATOR], 1])
      const patch = (mediaAgents: readonly string[] | null) => t.lib.stories.patch(t.story, { mediaAgents }).mediaAgents
      assert.deepEqual([patch([]), effective(), await runs()], [[], [], 0], "none for this story")
      assert.deepEqual([patch([VOICE]), effective(), await runs()], [[VOICE], [VOICE], 0], "this one in its place")
      assert.deepEqual([patch(null), effective(), await runs()], [null, [ILLUSTRATOR], 1], "the card's again")
      assert.deepEqual(t.lib.storyView(t.lib.stories.create(card.id)).mediaAgents, [ILLUSTRATOR])

      // a write of the card's other settings leaves the roles; none is no key at all
      t.lib.locals.write(card.id, {})
      assert.deepEqual(t.lib.locals.read(card.id).mediaAgents, [ILLUSTRATOR])
      t.lib.locals.write(card.id, { mediaAgents: [] })
      assert.equal("mediaAgents" in t.lib.locals.read(card.id), false)
    } finally {
      await t.end()
    }
  }))

test("a role taken off the story or its card gives up what it began, and not what the player asked for", async () => {
  for (const off of ["story", "card"] as const)
    await withTempDir(`media-unmount-${off}-`, async (dir) => {
      const t = await staged(dir + "/db", paintsOnce, { held: true })
      try {
        const id = await t.turn("Look up.")
        await t.reached
        const mount = (mediaAgents: readonly string[]) =>
          off === "story" ? t.lib.stories.patch(t.story, { mediaAgents }) : t.lib.locals.write(card.id, { mediaAgents })
        mount([])
        assert.equal(t.making(), undefined, off)
        mount([ILLUSTRATOR])
        const asked = send(t, { kind: "media", node: id, agent: ILLUSTRATOR })
        mount([])
        assert.equal(t.making()?.length, 1)
        t.letGo()
        await asked
        assert.equal(t.pictures(id).length, 1)
      } finally {
        await t.end()
      }
    })
})

test("a run nobody heard fail says so in the listing with its call, and a reader is told which turns to read again", () =>
  withTempDir("media-telemetry-", async (dir) => {
    let away = true
    const t = await staged(dir + "/db", (o) => {
      if (away) throw new Error("the studio is shut")
      return paintsOnce(o)
    })
    try {
      const row = () => t.lib.stories.list()[0]
      const id = await t.turn("Look up.")
      await vi.waitFor(() => assert.equal(row().mediaFailures?.length, 1))
      const before = row().contentRevision
      const [failed] = row().mediaFailures!
      assert.deepEqual([failed.node, failed.agent, failed.item], [id, ILLUSTRATOR, undefined])
      const filed = t.db.query("select node,json from call where seq=?").values(failed.callSeq!) as [number, string][]
      assert.equal(filed[0][0], id)
      assert.match(filed[0][1], /companion:illustrator/)

      away = false
      const revision = t.lib.session(t.story).revision()
      await send(t, { kind: "media", node: id, agent: ILLUSTRATOR })
      assert.equal(row().mediaFailures, undefined, "another in its place")
      assert.ok(row().contentRevision > before)
      assert.equal(t.lib.session(t.story).revision(), revision)
      await withServer(t.lib, async (base) => {
        const read = async (since?: number | string) => {
          const res = await fetch(`${base}/nodes${since === undefined ? "" : `?since=${since}`}`, {
            headers: { "x-tavern-story": String(t.story) },
          })
          const body = (await res.json()) as { nodes: { id: number }[]; contentRevision: number }
          return [body.nodes.map((n) => n.id), body.contentRevision] as const
        }
        const now = row().contentRevision
        const all = [...t.lib.session(t.story).log.nodes.keys()]
        assert.deepEqual(await read(before), [[id], now])
        assert.deepEqual(await read(now), [[], now])
        assert.deepEqual(await read(), [all, now])
        assert.deepEqual(await read("then"), [all, now])
      })
    } finally {
      await t.end()
    }
  }))
