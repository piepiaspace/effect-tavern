// A turn's media companions on a real store with a real outside server (#382): a slow tool that never holds the turn, the
// handles a model names pictures by and mends in its loop, what a node and its rows keep, what a run given up leaves
// behind (nothing), one item made again, and companions that stay silent until the player has set one up.
import assert from "node:assert/strict"
import { Effect } from "effect"
import type { AgentDefinition } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { readStage } from "@effect-tavern/runtime/support/script.ts"
import { test, vi } from "vite-plus/test"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { call } from "./chat-driver.ts"
import { collect, withServer, withTempDir } from "./helpers.ts"
import {
  card,
  commits,
  drawn,
  grant,
  ILLUSTRATOR,
  made,
  PAINT,
  paintsOnce,
  said,
  sees,
  SPEAK,
  staged,
  VOICE,
} from "./media-studio.ts"

test("a slow picture never holds the turn: the next is accepted while it is drawn, and it lands where it belongs", () =>
  withTempDir("media-slow-", async (dir) => {
    const t = await staged(
      dir + "/db",
      (o) =>
        made(o)
          ? commits({ illustrations: [{ mediaRef: "media:1", afterParagraph: 2, label: "The lamp", aspect: "3 / 4" }] })
          : call(PAINT, { subjects: ["lamp"] }, "paint"),
      { held: true },
    )
    try {
      const first = await t.turn("Look up.")
      await t.reached
      assert.deepEqual(t.making(), [{ node: first, agent: ILLUSTRATOR, label: "Paint a scene" }])
      assert.equal(t.lib.turn(t.story).busy, null, "the turn is over")
      const second = await t.turn("Walk on.")
      assert.notEqual(second, first)
      assert.equal(t.node(second).parent, first)
      assert.equal(t.node(first).generatedMedia, undefined)
      const revision = t.lib.session(t.story).revision()
      t.letGo()
      await t.settled()
      const hash = drawn("lamp")
      const [{ itemId }] = t.pictures(first)
      assert.match(itemId, /^[0-9a-f]{8}$/)
      const kept = { itemId, agent: ILLUSTRATOR, hash, label: "The lamp", afterParagraph: 2, aspect: "3 / 4" }
      assert.deepEqual(t.node(first).generatedMedia, { illustrations: [{ ...kept, ext: "png", mime: "image/png" }] })
      assert.deepEqual(t.shown(first), { illustrations: [{ ...kept, url: `/__media/${hash}.png` }] })
      assert.deepEqual([t.edges(first), t.edges(second)], [[hash], [hash]])
      assert.deepEqual(t.leases(), [])
      assert.equal(t.lib.session(t.story).revision(), revision, "a write decided meanwhile is still good")
    } finally {
      await t.end()
    }
  }))

test("a commit is checked against its own run's handles and mended in the loop; what it leaves unused is let go", () =>
  withTempDir("media-mend-", async (dir) => {
    const at = (mediaRef: string, afterParagraph = 1) => ({ mediaRef, afterParagraph })
    const t = await staged(dir + "/db", (o, n) => {
      const last = JSON.stringify(o.prompt.at(-1))
      switch (n) {
        case 1:
          return call(PAINT, { subjects: ["gate", "moth"] }, "paint")
        case 2:
          assert.match(last, /media:1.*media:2/)
          assert.doesNotMatch(said(o), /__media|[0-9a-f]{64}/, "a model is told no hash and no address")
          return commits({ illustrations: [at("media:99")] }, "c1")
        case 3:
          assert.match(last, /media:99: no tool returned this here/)
          return commits({ audio: [{ mediaRef: "media:1" }] }, "c2")
        case 4:
          assert.match(last, /media:1 is image: it goes in illustrations/)
          return commits({ illustrations: [at("media:1", 3)] }, "c3")
        case 5:
          assert.match(last, /afterParagraph is 3, and the scene has 1 to 2/)
          return commits({ illustrations: [{ ...at("media:1"), aspect: "wide" }] }, "c4")
        default:
          assert.match(said(o), /aspect must be a positive/)
          return commits({ illustrations: [at("media:1")] }, "c5")
      }
    })
    try {
      const id = await t.turn("Open the gate.")
      await t.settled()
      assert.equal(t.asked.length, 6)
      const [gate, moth] = [drawn("gate"), drawn("moth")]
      assert.deepEqual(t.node(id).generatedMedia, {
        illustrations: [
          {
            itemId: t.pictures(id)[0].itemId,
            agent: ILLUSTRATOR,
            hash: gate,
            ext: "png",
            mime: "image/png",
            afterParagraph: 1,
          },
        ],
      })
      assert.doesNotMatch(t.stored(id), /__media\//)
      assert.deepEqual(t.edges(id), [gate])
      assert.deepEqual([t.leases(), t.blobs()], [[], [gate]])
      assert.deepEqual([await t.media.has(gate), await t.media.has(moth)], [true, false])
    } finally {
      await t.end()
    }
  }))

test("cancelled or its turn dropped, a run writes nothing and leaves nothing behind", async () => {
  for (const how of ["cancel", "drop"] as const)
    await withTempDir(`media-${how}-`, async (dir) => {
      const t = await staged(dir + "/db", paintsOnce, { held: true })
      try {
        const id = await t.turn("Look up.")
        await t.reached
        if (how === "cancel")
          await withServer(t.lib, async (base) => {
            const stop = (query: string) =>
              fetch(`${base}/stop?${query}`, { method: "POST", headers: { "x-tavern-story": String(t.story) } })
            assert.deepEqual(await (await stop(`node=${id}&agent=${VOICE}`)).json(), { stopped: null })
            assert.equal(t.making()?.length, 1, "another companion's stop is not this one's")
            assert.deepEqual(await (await stop(`node=${id}&agent=${ILLUSTRATOR}`)).json(), { stopped: "halted" })
          })
        else await collect(t.lib.submit(t.story, { kind: "drop", node: id }))
        assert.equal(t.making(), undefined, how)
        t.letGo()
        await vi.waitFor(async () => assert.equal(await t.media.has(drawn("lamp")), false))
        assert.equal(t.lib.session(t.story).log.nodes.get(id)?.generatedMedia, undefined)
        assert.deepEqual([t.edges(id), t.leases(), t.blobs()], [[], [], []], how)
      } finally {
        await t.end()
      }
    })
})

test("prose edited, a run on what it was ends and the new turn is pictured for itself", () =>
  withTempDir("media-edit-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, { held: true })
    try {
      const id = await t.turn("Look up.")
      await t.reached
      await collect(t.lib.submit(t.story, { kind: "edit", node: id, text: "Nothing swings." }))
      const edited = t.lib.session(t.story).log.head!
      const at = t.making()?.map((job) => job.node)
      assert.deepEqual(at, [edited], "nobody waits on a picture of the words that were")
      t.letGo()
      await t.settled()
      assert.equal(t.node(id).generatedMedia, undefined)
      assert.deepEqual([t.edges(id), t.edges(edited), t.leases()], [[], [drawn("lamp")], []])
    } finally {
      await t.end()
    }
  }))

test("prose turned over in place under a run ends it, and the turn is pictured as it now reads", () =>
  withTempDir("media-stale-", async (dir) => {
    const t = await staged(dir + "/db", paintsOnce, {
      held: true,
      of: {
        ...card,
        lexicon: [{ id: "phrase", pattern: "is not .{0,18}? but", tag: "cliche" }],
        pipeline: { ...card.pipeline, polish: true },
      },
      narrate: (o) => {
        const { phase, targets } = readStage(o)
        if (phase !== "polish") return { text: "The gate is not open but shut. ".repeat(8) }
        return { text: JSON.stringify(Object.fromEntries(targets.map(([id]) => [id, "The gate is shut."]))) }
      },
    })
    try {
      const id = await t.turn("Look up.")
      await t.reached
      assert.ok(t.node(id).polished)
      await collect(t.lib.submit(t.story, { kind: "showPolished", node: id, shown: false }))
      assert.equal(t.making()?.length, 1, "one run, begun on the narrator's own words")
      t.letGo()
      await t.settled()
      const [before, after] = [t.asked[0], t.asked[1]].map(said)
      assert.ok(!before.includes("not open but shut") && after.includes("not open but shut"))
      assert.equal(t.asked.length, 3, "the first never reached its commit")
      assert.equal(t.pictures(id).length, 1)
      assert.deepEqual([t.edges(id), t.leases()], [[drawn("lamp")], []])
    } finally {
      await t.end()
    }
  }))

test("one item is made again in its own place, and the one it replaces is let go of", () =>
  withTempDir("media-again-", async (dir) => {
    let round = 0
    const t = await staged(
      dir + "/db",
      (o) => {
        const again = /Make one (picture|sound) anew: ([^.]+)\./.exec(said(o))
        if (!made(o)) {
          round++
          return sees(o, SPEAK)
            ? call(SPEAK, { subjects: [`line-${round}`] }, "speak")
            : call(PAINT, { subjects: again ? [`gate-${round}`] : ["gate", "lamp"] }, "paint")
        }
        if (sees(o, SPEAK)) return commits({ audio: [{ mediaRef: "media:1", label: "A line" }] })
        const one = { mediaRef: "media:1", afterParagraph: 1, label: "The gate" }
        if (again) assert.equal(again[2], "The gate")
        return commits({
          illustrations: again ? [one] : [one, { mediaRef: "media:2", afterParagraph: 2, label: "The lamp" }],
        })
      },
      { grants: { [ILLUSTRATOR]: ["paint"], [VOICE]: ["speak"] } },
    )
    try {
      const id = await t.turn("Look up.")
      await t.settled()
      const shows = () => t.shown(id)?.illustrations?.map((m) => ("hash" in m ? m.hash : ""))
      assert.deepEqual(shows(), [drawn("gate"), drawn("lamp")])
      const [line] = t.shown(id)!.audio!
      assert.deepEqual([line.agent, line.label, line.url], [VOICE, "A line", `/__media/${line.hash}.mp3`])
      const slots = () => t.pictures(id).map((m) => m.itemId)
      const [gate, lampAt] = slots()
      const events = await collect(t.lib.submit(t.story, { kind: "media", node: id, agent: ILLUSTRATOR, item: gate }))
      assert.deepEqual(
        events.filter((e) => e.kind === "change").map((e) => e.kind === "change" && e.node?.id),
        [id],
        "whoever asked reads the turn as it now is",
      )
      const [fresh, lamp] = shows()!
      assert.equal(lamp, drawn("lamp"))
      assert.notEqual(fresh, drawn("gate"))
      assert.deepEqual(slots(), [gate, lampAt], "the place is the same one")
      assert.deepEqual(t.edges(id), [fresh, lamp, line.hash].sort())
      assert.equal(await t.media.has(drawn("gate")), false)
      assert.deepEqual(t.leases(), [])
      const none = t.lib.submit.bind(t.lib, t.story, { kind: "media", node: id, item: "gone" })
      assert.throws(none, /no companion made such an item/)
    } finally {
      await t.end()
    }
  }))

test("a companion with no tool, no model or no offstage does nothing and says nothing; asked, it says what is missing", () =>
  withTempDir("media-dormant-", async (dir) => {
    const silent = async (t: Awaited<ReturnType<typeof staged>>) => {
      const id = await t.turn("Look up.")
      assert.equal(t.making(), undefined)
      assert.equal(t.asked.length, 0)
      assert.equal(t.node(id).generatedMedia, undefined)
      return id
    }
    const bare = await staged(dir + "/bare", paintsOnce, { grants: {} })
    try {
      const id = await silent(bare)
      await withServer(bare.lib, async (base) => {
        const res = await fetch(base, {
          method: "POST",
          headers: { "content-type": "application/json", "x-tavern-story": String(bare.story) },
          body: JSON.stringify({ kind: "media", node: id }),
        })
        assert.equal(res.status, 400)
        assert.match(await res.text(), /Settings → Agent/)
      })
      // the same library with no model for it: a tool alone begins nothing, and asked, it names the work that has none
      bare.lib.agents.set(ILLUSTRATOR, grant("paint"))
      bare.lib.locals.write(card.id, { mediaAgents: [ILLUSTRATOR] })
      const data = open(dir + "/bare")
      const poor = library({ data })
      try {
        assert.equal(poor.session(bare.story).prepareMedia(id, ILLUSTRATOR), undefined)
        const events = await collect(poor.submit(bare.story, { kind: "media", node: id, agent: ILLUSTRATOR }))
        assert.deepEqual(
          events.map((e) => (e.kind === "error" ? e.message : e.kind)),
          ["no model for media on companion:illustrator: pick one under Settings, Agents"],
        )
      } finally {
        await Effect.runPromise(poor.close)
        data.close()
      }
    } finally {
      await bare.end()
    }
    const shut = await staged(dir + "/shut", paintsOnce, {
      of: { ...card, pipeline: { ...card.pipeline, offstage: false } },
    })
    try {
      const id = await silent(shut)
      await collect(shut.lib.submit(shut.story, { kind: "media", node: id, agent: ILLUSTRATOR }))
      assert.equal(shut.node(id).generatedMedia?.illustrations?.length, 1, "the player's own ask needs no offstage")
    } finally {
      await shut.end()
    }
  }))

test("a card's own companion makes media once the player grants it a tool, and another card's never does", () =>
  withTempDir("media-card-", async (dir) => {
    const muralist: AgentDefinition = {
      id: "muralist",
      name: "Muralist",
      description: "Paints the harbour",
      knowledge: [],
      capabilities: [
        { id: "studio", label: "Outside tools", enabled: "default", capabilities: [{ kind: "external" }] },
      ],
      works: {
        media: {
          prompt: {
            parts: [
              { kind: "literal", text: "Paint it as a mural.", role: "system", zone: "static" },
              { kind: "input", slot: "scene" },
              { kind: "input", slot: "task" },
            ],
          },
          packs: ["studio"],
          completion: { kind: "json", exploration: { maxSteps: 6 } },
          cadence: "oneshot",
          budget: {},
          demands: { needs: ["tools"] },
        },
      },
    }
    const role = `card:${card.id}:muralist`
    const t = await staged(dir + "/db", paintsOnce, { grants: {}, of: { ...card, agents: [muralist] } })
    try {
      await t.turn("Look up.")
      assert.equal(t.making(), undefined, "declared is not granted")
      t.lib.agents.set(role, grant("paint"))
      await t.turn("Look around.")
      assert.equal(t.making(), undefined, "granted is not mounted")
      t.lib.locals.write(card.id, { mediaAgents: [role] })
      const id = await t.turn("Look again.")
      await t.settled()
      assert.match(said(t.asked[0]), /Paint it as a mural/)
      assert.deepEqual(
        t.node(id).generatedMedia?.illustrations?.map((m) => m.agent),
        [role],
      )
      t.lib.cards.install({ ...card, id: "elsewhere" as Card["id"] }, { via: "file" })
      const other = t.lib.stories.create("elsewhere" as Card["id"])
      assert.ok(!t.lib.session(other).mediaMounted().includes(role))
    } finally {
      await t.end()
    }
  }))
