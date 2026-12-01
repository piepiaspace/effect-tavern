import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { pieces, placeIn, prose, runs, share, sizes, upTo } from "../../provider/test/arbitraries.ts"
import { ProductId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import type { Product } from "../src/product.ts"
import { IncompleteStream, readTurnEvents, TURN_END_FRAME } from "../src/sse.ts"
import { initialWorld, recordTransaction, worldOn } from "../src/world.ts"

// ───────── sse.ts ─────────
const streams = {
  events: Arbitrary.array(
    Arbitrary.all({
      kind: Arbitrary.schema(Schema.Literals(["delta", "stage", "change"])),
      text: prose,
      data: Arbitrary.schema(Schema.Json),
    }),
    { maxLength: 6 },
  ),
  crlf: Schema.Boolean,
  sizes,
  end: share,
}
const encoder = new TextEncoder()
const body = (bytes: Uint8Array, at: readonly number[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces(bytes, at)) controller.enqueue(piece)
      controller.close()
    },
  })
const frame = (event: { kind: string }, crlf: boolean) => {
  const text = `event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`
  return encoder.encode(crlf ? text.replaceAll("\n", "\r\n") : text)
}
const join = (frames: readonly Uint8Array[]) => new Uint8Array(Buffer.concat(frames))
const sent = (events: readonly unknown[]): unknown => JSON.parse(JSON.stringify(events))

it.effect.prop(
  "readTurnEvents reads every event and the end however the bytes are cut",
  streams,
  ({ events, crlf, sizes }) =>
    Effect.promise(async () => {
      const keepalive = encoder.encode(": keepalive\n\n")
      const bytes = join([...events.flatMap((e) => [keepalive, frame(e, crlf)]), encoder.encode(TURN_END_FRAME)])
      const got: unknown[] = []
      assert.equal(await readTurnEvents<unknown>(body(bytes, sizes), (e) => got.push(e)), true)
      assert.deepEqual(got, sent(events))
    }),
  runs,
)

// EOF between frames is a connection that closed before the turn ended (false: the client reconnects); EOF inside one
// is `IncompleteStream`. Both keep every whole event before it.
it.effect.prop(
  "readTurnEvents tells EOF between frames from EOF inside one",
  streams,
  ({ events, crlf, sizes, end }) =>
    Effect.promise(async () => {
      const frames = events.map((e) => frame(e, crlf))
      const bytes = join(frames)
      const stop = placeIn(bytes.length, end)
      const ends = frames.map((_, i) => join(frames.slice(0, i + 1)).length)
      const got: unknown[] = []
      const read = readTurnEvents<unknown>(body(bytes.slice(0, stop), sizes), (e) => got.push(e))
      if (stop === 0 || ends.includes(stop)) assert.equal(await read, false)
      else await assert.rejects(read, IncompleteStream)
      assert.deepEqual(got, sent(events.slice(0, ends.filter((n) => n <= stop).length)))
    }),
  runs,
)

// ───────── log.ts ─────────
it.prop(
  "a log keeps its tree, its head and its ids through any writes, and a replica follows",
  {
    ops: Arbitrary.array(
      Arbitrary.all({
        op: Arbitrary.schema(Schema.Literals(["act", "swipe", "checkout", "leave", "drop"])),
        back: upTo(12), // the node this many before the newest, or the oldest
      }),
      { maxLength: 40 },
    ),
  },
  ({ ops }) => {
    let log = Log.of<Log.Noded>()
    let replica = log
    const given = new Set<Log.Id>()
    for (const { op, back } of ops) {
      const before = log.head
      const picked = [...log.nodes.keys()].at(-1 - Math.min(back, log.nodes.size - 1))
      if (picked === undefined && (op === "checkout" || op === "drop")) continue
      const [next, change] =
        op === "act"
          ? Log.add(log, { parent: log.head })
          : op === "swipe"
            ? Log.add(log, { parent: log.head === null ? null : Log.get(log, log.head).parent })
            : op === "checkout"
              ? Log.checkout(log, picked!)
              : op === "leave"
                ? Log.checkout(log, null)
                : Log.drop(log, picked!)
      log = next
      replica = Log.apply(replica, change)
      if (change.node) {
        assert.equal(given.has(change.node.id), false, "an id came back")
        given.add(change.node.id)
      }
      // the line is empty only when the player left it, or nothing is left to stand on; a drop never opens one
      const empty = log.nodes.size === 0 || op === "leave" || (op === "drop" && before === null)
      assert.equal(log.head === null, empty)
      if (log.head !== null) assert.deepEqual([log.nodes.has(log.head), Log.children(log, log.head)], [true, []])
      for (const node of log.nodes.values())
        assert.equal(node.parent === null || (log.nodes.has(node.parent) && node.parent < node.id), true)
      assert.deepEqual(replica, log)
    }
  },
  runs,
)

// ───────── world.ts ─────────
const people: Product = {
  id: ProductId.make("people"),
  role: "world",
  text: "People",
  shape: { kind: "table", max: 2, columns: [{ key: "name", type: "text" }] },
}
const scene: Product = {
  id: ProductId.make("scene"),
  role: "world",
  text: "Scene",
  shape: { kind: "record", keys: [{ key: "place", type: "text" }] },
  initial: { place: "inn" },
}
const products = [people, scene]

it.effect.prop(
  "a refused write changes nothing, the entry world is never touched, and the changes replay to the result",
  {
    ops: Arbitrary.array(
      Arbitrary.all({
        op: Arbitrary.schema(Schema.Literals(["insert", "patch", "remove", "place", "nothing"])),
        id: Arbitrary.schema(Schema.Literals(["e1", "e2", "e3", "absent"])),
        text: prose,
      }),
      { maxLength: 20 },
    ),
  },
  ({ ops }) =>
    Effect.promise(async () => {
      const base = initialWorld(products)
      const entry = structuredClone(base)
      let made = 0
      const { tools, current } = recordTransaction(products, base, undefined, undefined, () => `e${++made}`)
      const call = (name: string, input: unknown) =>
        tools[name].execute(input, { toolCallId: "x", signal: new AbortController().signal })
      for (const { op, id, text } of ops) {
        const before = current()
        const result = await (op === "insert"
          ? call("insert_people", { data: { name: text } })
          : op === "patch"
            ? call("patch_people", { entityId: id, patch: { name: text } })
            : op === "remove"
              ? call("remove_people", { entityId: id })
              : call("patch_scene", { patch: op === "place" ? { place: text } : {} }))
        if (!result.ok) {
          assert.deepEqual(current(), before)
          assert.equal((await call("finish_record", {})).ok, false)
        }
        assert.deepEqual(base, entry)
      }
      for (const target of ["people:insert", "people:e1", "people:e2", "people:e3", "people:absent", "scene"])
        await call("discard_error", { target })
      const finished = await call("finish_record", {})
      assert.equal(finished.ok, true)
      if (finished.ok)
        assert.deepEqual(worldOn(products, [finished.value as Parameters<typeof worldOn>[1][number]]), current())
    }),
  runs,
)
