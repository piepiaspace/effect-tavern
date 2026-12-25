// The write side's conversations on SQLite (runtime support/chat-writes.ts; the runtime runs the same in memory), and
// what only the file holds: the receipts' and drafts' hashes kept from GC, a target's receipts gone with it, the
// player's doors (GET /receipts, POST /receipts/:id/undo, the drafts) and `tavern receipts`.
import { it } from "@effect/vitest"
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { Effect } from "effect"
import { afterAll } from "vite-plus/test"
import { normalizeChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import { ROUTING_ID, snapshotHash } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { applyWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import {
  chatWriteScenarios,
  incidentGrant,
  ROUTING,
  TOOL_HAT,
  VENDOR,
} from "@effect-tavern/runtime/support/chat-writes.ts"
import { open } from "../src/data.ts"
import { catalogPorts } from "../src/library-ports.ts"
import { shelf } from "../src/shelf.ts"

const dir = mkdtempSync(join(tmpdir(), "tavern-chat-writes-"))
const file = join(dir, "tavern.db")
const data = open(file, { lock: false })
const raw = new Database(file)
afterAll(() => {
  raw.close()
  data.close()
  rmSync(dir, { recursive: true, force: true })
})
const cards = shelf(data)
const ports = catalogPorts(
  cards,
  () => ({ rows: {} }),
  data.writes,
  () => {
    throw new Error("these scenarios preview nothing")
  },
).writes!
const seed = () => {
  data.providers.put(VENDOR)
  data.hats.put(TOOL_HAT)
  data.routing.write(ROUTING)
}
const chat = (grant: boolean) => {
  const { id } = raw
    .query(
      `insert into story (kind, card, updated, chat, head, next, turns) values ('chat', null, ?, '{}', null, 0, 0) returning id`,
    )
    .get(Date.now()) as { id: number }
  const story = StoryId.make(id)
  if (grant) data.chats.bindGrant(story, incidentGrant(story))
  return story
}

chatWriteScenarios("on SQLite", (settings, grant) => {
  seed()
  const conversation = chat(grant)
  raw.query("update story set chat=? where id=?").run(JSON.stringify(normalizeChatSettings(settings)), conversation)
  return {
    store: data.chatStore(conversation),
    conversation,
    ports,
    manual: (t, value) => {
      if (t.kind !== "routing") throw new Error("the scenarios edit the routing by hand")
      data.routing.write(value)
    },
    install: (card, draft, at) => Effect.sync(() => cards.install(card, { via: "workshop" }, { draft, at }).id),
  }
})

const owner = { surface: "http" as const, ports: { writes: ports } }
const count = (sql: string, ...params: (string | number)[]) => (raw.query(sql).get(...params) as { n: number }).n

it.effect("on SQLite: a receipt's values outlive GC, and go with the target and its receipts", () =>
  Effect.gen(function* () {
    seed()
    data.routing.write(ROUTING)
    const before = yield* ports.targets.read({ kind: "hat", id: TOOL_HAT.id })
    const done = yield* applyWrite("config.apply", owner, {
      target: { kind: "hat", id: TOOL_HAT.id },
      revision: snapshotHash(before!.value),
      changes: [{ path: "/name", from: "Relay hat", to: "Plain relay hat" }],
      summary: "Rename it",
    })
    data.gc()
    for (const hash of [done.receipt.beforeHash, done.receipt.afterHash])
      assert.equal(count("select count(*) as n from blob where hash=?", hash), 1)
    // the hat's own deletion takes its receipts, and the values only they held
    data.hats.del(TOOL_HAT.id)
    assert.equal(count("select count(*) as n from mutation_receipt where target_id=?", TOOL_HAT.id), 0)
    assert.equal(count("select count(*) as n from blob where hash=?", done.receipt.afterHash), 0)
  }),
)

it.effect("on SQLite: a write that lost to another one in between lands nothing", () =>
  Effect.gen(function* () {
    seed()
    const r = yield* ports.targets.read({ kind: "routing", id: ROUTING_ID })
    const write = {
      target: { kind: "routing" as const, id: ROUTING_ID },
      revision: snapshotHash(r!.value),
      changes: [{ path: "/hat", from: "relay-hat" }],
      summary: "Take the hat off",
    }
    data.routing.write({ ...ROUTING, budget: { kind: "tokens", tokens: 4000 } })
    const refused = yield* Effect.flip(applyWrite("config.apply", owner, write))
    assert.equal(refused.code, "conflict")
    assert.equal(
      count("select count(*) as n from mutation_receipt where op='config.apply' and summary=?", "Take the hat off"),
      0,
    )
  }),
)

it.effect("on SQLite: a provider's key, headers and proxy are not on the face, and a write keeps them", () =>
  Effect.gen(function* () {
    seed()
    const p = yield* ports.targets.read({ kind: "provider", id: VENDOR.id })
    assert.doesNotMatch(JSON.stringify(p), /vault-7|sk-live|authorization"\s*:\s*"/)
    assert.deepEqual(p!.facts, { hasKey: true, headerNames: ["authorization"], proxy: "install" })
    yield* applyWrite("config.apply", owner, {
      target: { kind: "provider", id: VENDOR.id },
      revision: snapshotHash(p!.value),
      changes: [{ path: "/name", from: "Vendor", to: "Vendor relay" }],
      summary: "Name the relay",
    })
    const stored = data.providers.get(VENDOR.id)!
    assert.deepEqual([stored.name, stored.secret, stored.headers], ["Vendor relay", VENDOR.secret, VENDOR.headers])
    const touching = yield* Effect.flip(
      applyWrite("config.apply", owner, {
        target: { kind: "provider", id: VENDOR.id },
        revision: snapshotHash((yield* ports.targets.read({ kind: "provider", id: VENDOR.id }))!.value),
        changes: [{ path: "/apiKey", to: "sk-live-0123456789abcdef" }],
        summary: "Put a key in",
      }),
    )
    assert.equal(touching.code, "denied")
    assert.match(touching.message, /credential material/)
  }),
)
