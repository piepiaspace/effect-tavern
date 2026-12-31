import { test } from "vite-plus/test"
import { CardId, NodeId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
// The same application operations through a local caller and HTTP; no browser or real model.
import { fake } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { openLogbook } from "../src/logbook.ts"
import { Busy } from "@effect-tavern/runtime/src/run-gate.ts"
import { collect, parseSse, wired, withServer, withTempDir } from "./helpers.ts"

const stateOf = (initial: number): NonNullable<Card["state"]> => ({
  schema: {
    type: "object",
    properties: { score: { type: "integer", minimum: 0, maximum: 100 } },
    required: ["score"],
  },
  initial: { score: initial },
})

const card: Card = {
  id: CardId.make("headless"),
  title: "Original",
  fiction: [{ id: "secret", text: "PRIVATE FICTION" }],
  greetings: [{ text: "Hello" }],
  lore: [],
  guard: [],
  theaters: [{ id: ProductId.make("notes"), text: "Summarize the scene.", on: true }],
  state: stateOf(1),
}

const sse = (text: string) => parseSse(text).map((e) => e.data)
test("a host without a page serves the API alone", async () => {
  const ready = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const model = fake(async (call) => {
    const doc = readStage(call)
    if (doc.phase === "record" && Object.hasOwn(doc.schemas ?? {}, "state")) {
      ready.resolve()
      await release.promise
    }
    return defaultAnswer(doc, { notes: "N" })
  })
  const data = open(":memory:")
  const lib = library({ data, model: () => model })
  lib.cards.install(card, { via: "file" })
  const put = (value: unknown) => lib.cards.install(value, { via: "file" }, { replace: true })
  const direct = lib.stories.create(card.id)
  const remote = lib.stories.create(card.id)
  try {
    await withServer(lib, async (base) => {
      const http = (story: number, path: string, method = "GET", body?: unknown) =>
        fetch(base + path, {
          method,
          headers: { "x-tavern-story": String(story) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      assert.equal((await http(remote, "/bun:info")).status, 404)
      const invalid = { kind: "advance", input: { text: 42 } }
      assert.throws(() => lib.submit(direct, invalid))
      assert.equal((await http(remote, "/", "POST", invalid)).status, 400)
      assert.throws(() => lib.packs.put({ id: "p", name: 42 }))
      assert.equal((await http(remote, "/packs/p", "PUT", { name: 42 })).status, 400)
      assert.equal((await http(remote, `/stories/${remote}`, "PATCH", { pack: 42 })).status, 400)

      const greeting = { kind: "greet" }
      const localEvents = await collect(lib.submit(direct, greeting))
      const remoteEvents = sse(await (await http(remote, "/", "POST", greeting)).text())
      // each run its own id, each story its own row id & updated timestamp; the rest identical
      const unnamed = (es: unknown) =>
        JSON.parse(
          JSON.stringify(es)
            .replace(/"runId":"[^"]+"/g, '"runId":"*"')
            .replace(/"story":\{"kind":"story","id":\d+/g, '"story":{"kind":"story","id":0')
            .replace(/"updated":\d+/g, '"updated":0')
            .replace(/"contentRevision":\d+/g, '"contentRevision":0'),
        ) as unknown
      assert.deepEqual(unnamed(wired(localEvents)), unnamed(remoteEvents))
      assert.ok(!JSON.stringify(localEvents).includes("PRIVATE FICTION"))

      for (const invalid of [
        { ...card, theaters: [{ id: "aside", text: "Aside", surface: "bad" }] },
        { ...card, state: { ...card.state!, initial: { score: "bad" } } },
      ]) {
        assert.throws(() => lib.cards.save(card.id, invalid))
        assert.throws(() => put(invalid))
        assert.equal((await http(remote, "/cards?replace=1", "POST", invalid)).status, 400)
        assert.deepEqual(lib.cards.get(card.id), card) // the installed card stands
      }
      put({ ...card, title: "Installed", state: stateOf(7) })
      const installed = lib.session(direct)
      assert.equal(installed.meta.title, "Installed")
      assert.equal((installed.node(NodeId.make(0)).state as { score: number }).score, 7) // old logs deliberately reinterpret current state schema
      const context = await (await http(direct, "/context?node=0")).json()
      assert.deepEqual(context, wired(installed.activeContext(NodeId.make(0))))
      assert.equal(lib.cards.list().filter((c) => c.id === card.id).length, 1)

      const done = collect(lib.submit(direct, { kind: "advance", input: { text: "go" } }))
      await ready.promise
      const node = installed.log.head!
      assert.throws(() => lib.submit(direct, greeting), Busy)
      assert.throws(() => lib.submit(direct, { kind: "drop", node }), Busy)
      assert.equal((await http(direct, "/", "POST", greeting)).status, 409)
      assert.equal((await http(direct, "/", "POST", { kind: "drop", node })).status, 409)
      assert.throws(() => lib.submit(direct, { kind: "skipStage", node: 999, stage: "record" }))
      assert.equal((await http(direct, "/", "POST", { kind: "skipStage", node: 999, stage: "record" })).status, 400)

      const attachment = lib.attach(direct)!
      assert.equal(attachment.phase, "record")
      const attached = collect(attachment.events)
      put({ ...card, title: "Next", state: stateOf(9) })
      // the running turn keeps the assembly it began on; the story's own reads, and an idle sibling's, see the new card
      assert.equal(lib.session(direct), installed)
      assert.equal(lib.session(direct).meta.title, "Next")
      assert.equal(lib.session(remote).meta.title, "Next")
      const skipped = await collect(lib.submit(direct, { kind: "skipStage", node, stage: "record" }))
      assert.equal(skipped[0]?.kind, "change")
      release.resolve()
      const finished = await done
      assert.ok(finished.some((e) => e.kind === "stage" && e.phase === "record"))
      assert.ok((await attached).some((e) => e.kind === "change" && e.node?.stages?.record?.status === "skipped"))
      assert.ok(finished.every((e) => e.kind !== "change" || !e.node || !("turn" in e.node)))
      assert.equal((lib.session(direct).node(node).state as { score: number }).score, 9) // a projection folds on the card as it stands
      assert.equal(lib.session(direct).meta.title, "Next")
      assert.equal(lib.attach(direct), undefined)
      assert.equal(lib.stop(direct), null)
      const trace = lib.trace(direct, node)
      assert.ok(trace.some((c) => c.msgs.length > 0))
      assert.deepEqual(await (await http(direct, `/nodes/${node}/trace`)).json(), wired(trace))
    })
  } finally {
    release.resolve()
    await Effect.runPromise(lib.close)
    data.close()
  }
})

test("Hold one model response until the other branch has published its change on this Run", async () => {
  for (const slow of ["settlement", "options", "stop", "stop-passage", "skip", "failure", "retry"] as const) {
    const ready = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const requests: string[] = []
    let fail = true
    // Hold the request in the fake itself so the streamed settlement and the direct products share the gate.
    const scripted = fake(async (o) => {
      const d = readStage(o)
      if (d.phase !== "record") return defaultAnswer(d)
      const settlement = Object.hasOwn(d.schemas ?? {}, "state")
      requests.push(settlement ? "settlement" : d.asked.join(","))
      if (settlement) assert.ok(!d.asked.includes("options"))
      const holdSettlement = slow === "settlement" || slow === "skip"
      if ((holdSettlement && settlement) || (slow !== "settlement" && d.asked.includes("options")))
        await release.promise
      if (fail && ((slow === "failure" && d.asked.includes("forum")) || (slow === "retry" && settlement)))
        throw Error("scripted failure")
      return defaultAnswer(d, { options: ["A"], forum: "F" })
    })
    const data = open(":memory:")
    await withTempDir("theater-run-", async (dir) => {
      try {
        const logbook = openLogbook({ dir, level: "quiet" })
        const lib = library({ data, model: () => scripted, logbook })
        lib.cards.install(
          {
            ...card,
            ...(slow === "stop-passage" && { passages: [{ when: { all: [] }, text: "Next scene" }] }),
            theaters: [
              {
                id: "options",
                text: "List the next actions.",
                schema: { type: "array", items: { type: "string" } },
                surface: "composer",
                on: true,
              },
              { id: "forum", text: "Forum", on: true },
            ],
          },
          { via: "file" },
        )
        const id = lib.stories.create(card.id)
        const act = { kind: "advance", input: { text: "go" } }
        const s = lib.session(id)
        const ended = collect(
          lib.submit(id, act).pipe(
            Stream.tap((e) =>
              Effect.sync(() => {
                if (e.kind !== "change" || !e.node) return
                const t = s.log.nodes.get(e.node.id)!
                if (
                  slow === "skip"
                    ? t.theaters.forum
                    : slow === "settlement"
                      ? t.theaters.options
                      : t.stages?.record !== undefined
                )
                  ready.resolve()
              }),
            ),
          ),
        )
        await ready.promise
        assert.throws(() => lib.submit(id, act), Busy)
        const node = s.log.head!
        const before = s.log.nodes.get(node)!
        if (slow === "settlement" || slow === "skip") assert.equal(before.stages?.record, undefined)
        if (slow !== "settlement") assert.equal(before.theaters.options, undefined)
        if (slow === "skip") {
          // the skip cuts the record alone: the theaters beside it go on to their answers
          await collect(lib.submit(id, { kind: "skipStage", node, stage: "record" }))
          assert.equal(s.log.nodes.get(node)!.stages?.record?.status, "skipped")
          release.resolve()
          await ended
          assert.equal(s.log.nodes.get(node)!.stages?.record?.status, "skipped")
          assert.deepEqual(s.log.nodes.get(node)!.theaters, { forum: "F", options: ["A"] })
          assert.equal(lib.attach(id), undefined)
          return
        }
        if (slow === "stop" || slow === "stop-passage") {
          assert.equal(lib.stop(id), "halted")
          await ended
          await logbook.flush()
          const log = JSON.parse(readFileSync(join(dir, "turns.jsonl"), "utf8").trim())
          assert.equal(log.end, "landed")
          // the stop ends the whole run: the theater still out is cut, and the passage never starts
          assert.equal(s.log.nodes.get(node)!.stages?.passage, undefined)
          assert.equal(s.log.head, node)
        }
        release.resolve()
        const events = await ended
        fail = false
        if (slow === "retry") {
          assert.equal(s.log.nodes.get(node)!.stages?.record?.status, "failed")
          const before = requests.length
          await collect(lib.submit(id, { kind: "runStage", node, stage: "record" }))
          assert.deepEqual(requests.slice(before), ["settlement"])
        } else assert.ok(events.every((e) => e.kind !== "error"))
        assert.equal(s.log.nodes.get(node)!.stages?.record?.status, "committed")
        if (slow === "stop" || slow === "stop-passage") {
          assert.equal(s.log.nodes.get(node)!.theaters.options, undefined)
          await collect(lib.submit(id, act))
        } else {
          if (slow === "failure") {
            assert.equal(s.log.nodes.get(node)!.theaters.forum, undefined)
            assert.ok(lib.trace(id, node).some((c) => c.product === "forum" && c.fault))
            assert.deepEqual(s.log.nodes.get(node)!.stages?.theater, {
              status: "failed",
              code: "internal",
              error: "scripted failure",
              failedProducts: ["forum"],
            })
            await collect(lib.submit(id, { kind: "runStage", node, stage: "theater", product: "forum" }))
          }
          assert.deepEqual(s.log.nodes.get(node)!.theaters, { options: ["A"], forum: "F" })
        }
      } finally {
        release.resolve()
        data.close()
      }
    })
  }
})
