import { it } from "@effect/vitest"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
import { traced } from "../src/sqlite-calls.ts"
import { createDehydrateCache, dehydrateCall, hydrateCall } from "../src/stored-call.ts"

interface TestNode extends L.Noded {
  text: string
}

const longText = (label: string) => `${label}: ${"lorem ipsum dolor sit amet ".repeat(10)}`

const makeMsg = (role: "user" | "assistant", content: string): Call["msgs"][number] => ({
  role,
  content,
})

const makeCall = (msgs: Call["msgs"], out: unknown = null, trace?: Call["trace"]): Call => ({
  kind: "call",
  phase: "narrate",
  msgs,
  ...(trace && { trace }),
  out,
  usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
  ms: 12,
})

const PROBE_SQL = "select value from json_each(?) where value not in (select hash from blob)"

const recordingProbes = <A>(fn: () => A): [A, string[][]] => {
  const probed: string[][] = []
  const original = Object.getOwnPropertyDescriptor(Database.prototype, "query")!
  Object.defineProperty(Database.prototype, "query", {
    ...original,
    value: function (this: Database, sql: string, ...rest: unknown[]) {
      const stmt = Reflect.apply(original.value as (...a: unknown[]) => unknown, this, [sql, ...rest]) as {
        values: (...params: unknown[]) => unknown
      }
      if (sql === PROBE_SQL) {
        const origValues = stmt.values.bind(stmt)
        stmt.values = (...params: unknown[]) => {
          probed.push(JSON.parse(String(params[0])) as string[])
          return origValues(...params)
        }
      }
      return stmt
    },
  })
  try {
    return [fn(), probed]
  } finally {
    Object.defineProperty(Database.prototype, "query", original)
  }
}

it("dehydrateCall with a shared cache produces byte-identical envelopes and object maps across fresh objects and LRU eviction", () => {
  const cache = createDehydrateCache({ maxStrings: 4, maxEntries: 3 })
  const sharedBody = "正文😀".repeat(40)
  const prefix = "剧场🎭\n<message>\n"
  const tail = "\n</message>\n结束"
  const description = prefix + sharedBody + tail

  const buildCall = (step: number): Call => ({
    kind: "call",
    phase: "narrate",
    ms: step,
    usage: { input: step, output: 1, cacheRead: 0, cacheWrite: 0 },
    msgs: [
      makeMsg("user", sharedBody),
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: `tool-${step % 2}`,
            toolName: "docs_read",
            output: { type: "text", value: longText(`tool-output-${step % 2}`) },
          },
        ],
      },
      makeMsg("assistant", longText(`reply-${step}`)),
    ],
    trace: [
      {
        index: 0,
        role: "user",
        spans: [{ start: 0, end: 10, source: "history", text: sharedBody }],
      },
      {
        index: 1,
        role: "assistant",
        spans: [{ start: 0, end: 10, source: "step", text: longText(`trace-${step}`) }],
      },
    ] as unknown as Call["trace"],
    deliver: "tool",
    tool: { name: "reply", description, param: "text" },
    wrap: {
      traces: [],
      context: { start: 0, end: description.length },
      sections: [
        {
          trace: 0,
          start: prefix.length - "<message>\n".length,
          end: prefix.length + sharedBody.length + "\n</message>".length,
          body: { start: prefix.length, end: prefix.length + sharedBody.length },
        },
      ],
    },
    out: {
      $esc: { $text: sharedBody },
      surrogate: sharedBody + "\ud800",
      prototypeKey: JSON.parse('{"__proto__":{"constructor":"x"}}'),
      optional: undefined,
    },
  })

  for (let step = 0; step < 6; step++) {
    const callA = buildCall(step)
    const callB = buildCall(step)
    const uncached = dehydrateCall(callA)
    const cached = dehydrateCall(callB, cache)

    assert.equal(JSON.stringify(cached.envelope), JSON.stringify(uncached.envelope))
    assert.deepEqual(cached.objects, uncached.objects)
    assert.deepEqual(hydrateCall(cached.envelope, cached.objects), JSON.parse(JSON.stringify(callB)))
    assert.ok(cache.strings.size <= 4)
    assert.ok(cache.entries.size <= 3)
  }
})

it("probes SQLite only for new hashes on consecutive steps, skips the probe when all hashes are known, and resets on read()", () => {
  const data = open(":memory:")
  try {
    const story = data.stories.create(CardId.make("cache-probes"))
    const store = data.store<TestNode>(story)
    const h = L.hold(store)

    const body1 = longText("message-1")
    const body2 = longText("message-2")
    const body3 = longText("message-3")

    const call1 = makeCall([makeMsg("user", body1), makeMsg("assistant", body2)])
    const hashes1 = new Set(dehydrateCall(call1).objects.keys())
    assert.ok(hashes1.size >= 2)

    const [, probes1] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent: null, text: "step-1" }), {
        node: NodeId.make(0),
        calls: [call1],
      })
    })
    assert.equal(probes1.length, 1)
    assert.deepEqual(new Set(probes1[0]), hashes1)

    // Step 2: fresh objects repeating step 1's prefix + one new message.
    const call2 = makeCall([makeMsg("user", body1), makeMsg("assistant", body2), makeMsg("user", body3)])
    const hashes2 = new Set(dehydrateCall(call2).objects.keys())
    const onlyNew = new Set([...hashes2].filter((hash) => !hashes1.has(hash)))
    assert.ok(onlyNew.size > 0)

    const [, probes2] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent: NodeId.make(0), text: "step-2" }), {
        node: NodeId.make(1),
        calls: [call2],
      })
    })
    assert.equal(probes2.length, 1)
    assert.deepEqual(new Set(probes2[0]), onlyNew)
    for (const hash of hashes1) assert.ok(!probes2[0].includes(hash))

    // Step 3: fresh objects with no new hashes -> skips SQLite json_each probe completely.
    const call3 = makeCall([makeMsg("user", body1), makeMsg("assistant", body2), makeMsg("user", body3)])
    const [, probes3] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent: NodeId.make(1), text: "step-3" }), {
        node: NodeId.make(2),
        calls: [call3],
      })
    })
    assert.equal(probes3.length, 0)

    // Hydrated calls and call_ref edges are complete for every node.
    assert.deepEqual(data.calls(story).get(NodeId.make(0)), [call1])
    assert.deepEqual(data.calls(story).get(NodeId.make(1)), [call2])
    assert.deepEqual(data.calls(story).get(NodeId.make(2)), [call3])

    // Reloading the store clears knownHashes, so the next commit re-probes SQLite.
    store.read()
    const call4 = makeCall([makeMsg("user", body1)])
    const expected4 = new Set(dehydrateCall(call4).objects.keys())
    const [, probes4] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent: NodeId.make(2), text: "step-4" }), {
        node: NodeId.make(3),
        calls: [call4],
      })
    })
    assert.equal(probes4.length, 1)
    assert.deepEqual(new Set(probes4[0]), expected4)
  } finally {
    data.close()
  }
})

it("does not add hashes to knownHashes on a rolled-back trace write and re-inserts evicted blobs after GC", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-call-cache-"))
  try {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const story = data.stories.create(CardId.make("cache-safety"))
    const lost: unknown[] = []
    const store = data.store<TestNode>(story, (cause) => lost.push(cause))
    const h = L.hold(store)

    // 1. Force a trace batch rollback and verify hashes are NOT recorded in knownHashes.
    const raw = new Database(file)
    raw.exec("create trigger refuse before insert on call begin select raise(abort, 'refused'); end")

    const rolledBackBody = longText("rolled-back-body")
    const rolledBackHash = hashUtf8(rolledBackBody)
    const rolledBackCall = makeCall([makeMsg("user", rolledBackBody)], rolledBackBody)

    h.commit(L.add(h.log, { parent: null, text: "n0" }), {
      node: NodeId.make(0),
      calls: [rolledBackCall],
    })
    assert.equal(lost.length, 1)
    assert.equal(raw.query("select 1 from blob where hash = ?").get(rolledBackHash), null)
    assert.deepEqual(data.calls(story).get(NodeId.make(0)), [])

    // Drop trigger; committing the same payload again must probe and insert the missing blob.
    raw.exec("drop trigger refuse")
    const [, afterRollbackProbes] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent: NodeId.make(0), text: "n1" }), {
        node: NodeId.make(1),
        calls: [rolledBackCall],
      })
    })
    assert.equal(afterRollbackProbes.length, 1)
    assert.ok(afterRollbackProbes[0].includes(rolledBackHash))
    assert.ok(raw.query("select 1 from blob where hash = ?").get(rolledBackHash))
    assert.deepEqual(data.calls(story).get(NodeId.make(1)), [rolledBackCall])

    // 2. Evict node 1 past `traced` (200) so `rolledBackHash` is GC'd and removed from knownHashes.
    let parent = NodeId.make(1)
    for (let i = 0; i < traced; i++) {
      const nextId = h.log.next
      h.commit(L.add(h.log, { parent, text: `fill-${i}` }), {
        node: nextId,
        calls: [makeCall([makeMsg("user", longText(`filler-${i}`))])],
      })
      parent = nextId
    }
    assert.deepEqual(data.calls(story).get(NodeId.make(1)), [])
    assert.equal(raw.query("select 1 from blob where hash = ?").get(rolledBackHash), null)

    // Reusing `rolledBackBody` must probe SQLite, re-insert the GC'd blob, and hydrate cleanly.
    const reuseId = h.log.next
    const [, reuseProbes] = recordingProbes(() => {
      h.commit(L.add(h.log, { parent, text: "reuse" }), {
        node: reuseId,
        calls: [rolledBackCall],
      })
    })
    assert.equal(reuseProbes.length, 1)
    assert.ok(reuseProbes[0].includes(rolledBackHash))
    assert.ok(raw.query("select 1 from blob where hash = ?").get(rolledBackHash))
    assert.deepEqual(data.calls(story).get(reuseId), [rolledBackCall])

    raw.close()
    data.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
