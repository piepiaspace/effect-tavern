import { it } from "@effect/vitest"
import { vi } from "vite-plus/test"
import type { NoteDeltaOp } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
// Calls filed at the store's seam (log.ts `Store` meta, session.ts `Filed`, sqlite-stories.ts `store`): a node change and the
// calls that ride on it are one write batch; calls with no node change ride a node-less change under a node already
// there; a turn that fails after its node landed files its failed call under it; an amend keeps the node's trace; a
// filing that arrives after its story is gone writes nothing and throws nothing.
import { fake, fakeText } from "@effect-tavern/provider"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Database } from "bun:sqlite"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { chat, recordingPlayer as player } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { shelf } from "../src/shelf.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"

interface N extends L.Noded {
  text: string
  noteOps?: readonly NoteDeltaOp[]
}
const call = (phase: Call["phase"], out: unknown = null): Call => ({
  kind: "call",
  phase,
  out,
  msgs: [{ role: "user", content: "共享的请求".repeat(20) }],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ms: 0,
})
/** Every write or read batch on a bun connection is one immediate transaction (sqlite-batch.ts `batch`). */
const counting = <A>(f: () => A): [A, number] => {
  const original = Object.getOwnPropertyDescriptor(Database.prototype, "transaction")!
  let n = 0
  Object.defineProperty(Database.prototype, "transaction", {
    ...original,
    value: function (this: Database, ...a: unknown[]) {
      n++
      return Reflect.apply(original.value as (...a: unknown[]) => unknown, this, a)
    },
  })
  try {
    return [f(), n]
  } finally {
    Object.defineProperty(Database.prototype, "transaction", original)
  }
}

it("a node change and its calls are one write batch, and the trace never costs the node", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-filing-"))
  try {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const story = data.stories.create(CardId.make("filed"))
    const h = L.hold(data.store<N>(story))
    const [, bare] = counting(() => h.commit(L.add(h.log, { parent: null, text: "a" })))
    assert.equal(bare, 1) // no calls: the node's write alone
    const [, filed] = counting(() =>
      h.commit(L.add(h.log, { parent: NodeId.make(0), text: "b" }), {
        node: NodeId.make(1),
        calls: [call("narrate", "b"), call("record", "b")],
      }),
    )
    assert.equal(filed, 2) // one read (new blobs, expired nodes), then the node and its calls in one write
    assert.deepEqual(data.calls(story).get(NodeId.make(1)), [call("narrate", "b"), call("record", "b")])
    // the trace never costs the node: a call that cannot be written leaves the change saved alone, and `lost` hears why
    const raw = new Database(file)
    raw.exec("create trigger refuse before insert on call begin select raise(abort, 'refused'); end")
    raw.close()
    const heard: unknown[] = []
    const guarded = L.hold(data.store<N>(story, (cause) => heard.push(cause)))
    guarded.commit(L.add(guarded.log, { parent: NodeId.make(1), text: "c" }), {
      node: NodeId.make(2),
      calls: [call("narrate")],
    })
    assert.deepEqual(
      data
        .store<N>(story)
        .read()!
        .nodes.map((n) => n.id),
      [0, 1, 2],
    )
    assert.deepEqual(data.calls(story).get(NodeId.make(2)), [])
    assert.equal(heard.length, 1)
    assert.match(String(heard[0]), /refused/)
    // the change's own failure is still thrown, and nobody is told the trace was lost
    const again = new Database(file)
    again.exec("drop trigger refuse")
    again.exec("create trigger refuse before insert on node begin select raise(abort, 'no node'); end")
    again.close()
    assert.throws(
      () =>
        guarded.commit(L.add(guarded.log, { parent: NodeId.make(2), text: "d" }), {
          node: NodeId.make(3),
          calls: [call("narrate")],
        }),
      /no node/,
    )
    assert.equal(heard.length, 1)
    data.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it("calls with no node change ride a node-less change under a node already there, and an amend keeps them", () => {
  const data = open(":memory:")
  const story = data.stories.create(CardId.make("filed"))
  const h = L.hold(data.store<N>(story))
  h.commit(L.add(h.log, { parent: null, text: "a" }), { node: NodeId.make(0), calls: [call("narrate", "a")] })
  const before = data.store<N>(story).read()
  const c = h.commit([h.log, { head: h.log.head }], { node: NodeId.make(0), calls: [call("record", "late")] })
  assert.deepEqual(c, { head: 0 })
  assert.deepEqual(data.store<N>(story).read(), before) // the tree as it was
  assert.deepEqual(data.calls(story).get(NodeId.make(0)), [call("narrate", "a"), call("record", "late")])
  // an amend upserts the node in place: its trace stays, and the calls it carries join it
  h.commit(L.amend(h.log, NodeId.make(0), { text: "a'" }))
  h.commit(L.amend(h.log, NodeId.make(0), { text: "a''" }), { node: NodeId.make(0), calls: [call("polish")] })
  assert.equal(data.store<N>(story).read()!.nodes[0].text, "a''")
  assert.deepEqual(
    data
      .calls(story)
      .get(NodeId.make(0))
      .map((c) => c.phase),
    ["narrate", "record", "polish"],
  )
  // a story removed under a late filing: nothing written, nothing thrown
  data.stories.del(story)
  h.commit([h.log, { head: h.log.head }], { node: NodeId.make(0), calls: [call("record", "after")] })
  assert.deepEqual(data.calls(story).list(), {})
  data.close()
})

it("the shelf observes trace-only commits and orders stories even within the same millisecond", () => {
  const data = open(":memory:")
  const clock = vi.spyOn(Date, "now").mockReturnValue(1234)
  try {
    const card = CardId.make("filed")
    const story = data.stories.create(card)
    const h = L.hold(data.store<N>(story))
    h.commit(L.add(h.log, { parent: null, text: "a" }))
    const before = data.stories.list()[0].updated
    const other = data.stories.create(card)
    assert.equal(data.stories.list()[0].id, other)
    h.commit([h.log, { head: h.log.head }], { node: NodeId.make(0), calls: [call("direct")] })
    const [first, second] = data.stories.list()
    assert.deepEqual([first.id, second.id], [story, other])
    assert.ok(first.updated > second.updated && second.updated > before)
  } finally {
    clock.mockRestore()
    data.close()
  }
})

for (const mode of ["agent", "direct"] as const)
  it.effect(`a record in ${mode} mode that fails after its node landed files the failed call under that node`, () =>
    Effect.gen(function* () {
      const data = open(":memory:")
      try {
        shelf(data).install(chat, { via: "file" }, { replace: true })
        data.packs.put(player.pack!)
        const model = fake((o) => {
          const doc = readStage(o)
          if (Object.hasOwn(doc.schemas ?? {}, "state") && o.prompt.some((m) => fakeText(m).includes("lost"))) {
            if (doc.tools.includes("commit")) throw new Error("settlement unavailable")
            return { text: "not json" }
          }
          return defaultAnswer(doc, { options: ["A", "B"] })
        })
        const lib = library({ data, model: () => model })
        if (mode === "direct") lib.agents.set("builtin:worldkeeper", { packs: { settlement: false } })
        const story = lib.stories.create(chat.id)
        const events = yield* Stream.runCollect(
          lib.turn(story).start({ kind: "advance", parent: null, input: { text: "lost" } }),
        )
        assert.ok([...events].every((e) => e.kind !== "error"))
        const node = lib.session(story).log.head!
        const turn = lib.session(story).log.nodes.get(node)!
        assert.equal(turn.stages?.record?.status, "failed")
        assert.deepEqual(turn.theaters.options, ["A", "B"])
        const calls = lib.calls(story).get(node)
        assert.ok(calls.some((c) => c.phase === "narrate" && !c.fault))
        const settlement = calls.filter((c) => c.phase === "record" && !c.product)
        assert.equal(settlement.length, 1)
        assert.equal(settlement[0].execution ?? "direct", mode)
        assert.ok(settlement[0].fault)
        assert.ok(calls.some((c) => c.product === "options" && !c.fault))
        assert.deepEqual(Object.keys(lib.calls(story).list()), [String(node)])
      } finally {
        data.close()
      }
    }),
  )

it("a commit sharing a new blob hash between a note body and a call trace preserves both without traceLost", () => {
  const data = open(":memory:")
  try {
    const story = data.stories.create(CardId.make("filed"))
    const lost: unknown[] = []
    const h = L.hold(data.store<N>(story, (cause) => lost.push(cause)))
    const shared = "A shared note body and call payload long enough to dehydrate into the blob table. ".repeat(3)
    const hash = hashUtf8(shared)
    const noteCall: Call = {
      kind: "call",
      phase: "record",
      out: shared,
      msgs: [{ role: "user", content: shared }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ms: 0,
    }
    h.commit(
      L.add(h.log, {
        parent: null,
        text: "a",
        noteOps: [
          {
            op: "upsert",
            note: {
              key: "k",
              summary: "s",
              bodyHash: hash,
              turnRefs: [NodeId.make(0)],
              updatedAtTurn: NodeId.make(0),
            },
          },
        ],
      }),
      {
        node: NodeId.make(0),
        calls: [noteCall],
        bodies: new Map([[hash, shared]]),
      },
    )
    assert.deepEqual(lost, [])
    assert.equal(data.evidence(story).readNoteBodies([hash]).get(hash), shared)
    assert.deepEqual(data.calls(story).get(NodeId.make(0)), [noteCall])
  } finally {
    data.close()
  }
})
