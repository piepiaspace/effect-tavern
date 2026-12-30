import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { test } from "vite-plus/test"
import { BUILTIN_AGENTS } from "@effect-tavern/runtime/src/agents/builtin.ts"
import { snapshotHash } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { applyWrite, undoReceipt } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { CardId, ExternalMcpId, HatId, ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { open } from "../src/data.ts"
import { Refused } from "../src/errors.ts"
import { library } from "../src/library.ts"
import { batch } from "../src/sqlite-batch.ts"
import { unreachable } from "../src/sqlite-queries.ts"
import { withTempDir } from "./helpers.ts"
import type { WorkDelta } from "@effect-tavern/runtime/src/agents/index.ts"

const empty = revisionHash({})
const changed = (e: unknown) => e instanceof Refused && e.code === "asset-changed" && e.status === 409
const narrator = "builtin:narrator"
const target = (id: string) => ({ kind: "agent", id }) as const

test("the catalog includes unset roles while the store persists only nonempty deltas and a separate ceiling", () => {
  const data = open(":memory:")
  try {
    assert.deepEqual(
      data.writes.list("agent"),
      BUILTIN_AGENTS.map(({ id }) => ({ id, value: {} })),
    )
    assert.deepEqual(data.agents.list(), {})
    assert.equal(data.writes.read(target("builtin:unknown")), undefined)
    assert.equal(data.budget.read(), undefined)
    const before = data.configVersion()
    const settings = { works: { narrate: { userAdditions: "记下回声。" } }, packs: { narrate: true } }
    data.agents.write(narrator, { ...settings, knowledge: {}, works: { ...settings.works, polish: {} } })
    assert.ok(data.configVersion() > before)
    data.budget.write({ ceiling: null }, empty)
    assert.deepEqual(data.writes.read(target(narrator))?.state.value, settings)
    assert.throws(() => data.budget.write(undefined, empty), changed)
    assert.deepEqual(data.agents.list(), { [narrator]: settings })
    data.agents.write(narrator, { works: { narrate: { userAdditions: "" } } })
    assert.deepEqual(data.agents.read(narrator), {})
    assert.deepEqual(data.agents.list(), {})
    assert.deepEqual(data.budget.read(), { ceiling: null })
    data.budget.write(undefined, revisionHash({ ceiling: null }))
    assert.equal(data.budget.read(), undefined)
  } finally {
    data.close()
  }
})

test("what a role names goes from every role in the write that takes it away: one batch, one version", () =>
  withTempDir("role-references-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const db = new Database(file)
    const [relay, other] = ["relay", "other"].map((id) => ProviderId.make(id))
    const provider = (id: typeof relay, ...models: string[]) => ({
      id,
      name: id,
      enabled: true,
      defaultFormat: "openai-compatible" as const,
      endpoints: {},
      models: models.map((m) => ({ id: ModelId.make(m) })),
    })
    const pair = (provider: typeof relay, model: string) => ({ provider, model: ModelId.make(model) })
    const [hat, kept] = ["h", "kept"].map((id) => HatId.make(id))
    const [lab, desk] = ["lab", "desk"].map((id) => ExternalMcpId.make(id))
    const [, keeper, author, sweep] = BUILTIN_AGENTS.map((a) => a.id)
    /** The one write `change` is: undone whole when a role's row cannot follow it, else one version on. */
    const once = (gone: () => boolean, change: () => void) => {
      const before = data.agents.list()
      db.run("create trigger held before update on agent_role begin select raise(abort,'held'); end")
      assert.throws(change, /held/)
      assert.deepEqual([gone(), data.agents.list()], [false, before])
      db.run("drop trigger held")
      const version = data.configVersion()
      change()
      assert.deepEqual([gone(), data.configVersion()], [true, version + 1])
    }
    try {
      data.providers.put(provider(relay, "a", "b"))
      data.providers.put(provider(other, "a"))
      for (const id of [hat, kept]) data.hats.put({ id, name: id })
      for (const id of [lab, desk]) data.externalMcp.put({ id, name: id, url: "http://localhost:1" })
      const grant = (serverId: typeof lab) => ({ serverId, tools: ["draw"] })
      const additions = { userAdditions: "记下回声。" }
      const works = { compile: { model: pair(other, "a"), hat: kept } }
      data.agents.write(narrator, {
        works: { narrate: { model: pair(relay, "a"), hat, ...additions }, polish: { model: pair(relay, "b"), hat } },
      })
      data.agents.write(keeper, {
        works: { record: { model: pair(relay, "b") } },
        externalMcp: [grant(lab), grant(desk)],
      })
      data.agents.write(author, { works })
      data.agents.write(sweep, { externalMcp: [grant(lab)] })

      once(
        () => data.providers.get(relay)!.models.length === 1,
        () => data.providers.put(provider(relay, "a")),
      )
      once(
        () => !data.hats.get(hat),
        () => data.hats.del(hat),
      )
      once(
        () => !data.externalMcp.get(lab),
        () => data.externalMcp.del(lab),
      )
      assert.deepEqual(data.agents.list(), {
        [narrator]: { works: { narrate: { model: pair(relay, "a"), ...additions } } },
        [keeper]: { externalMcp: [grant(desk)] },
        [author]: { works },
      })
      once(
        () => !data.providers.get(relay),
        () => data.providers.del(relay),
      )
      once(
        () => data.externalMcp.get(desk)?.url === "http://localhost:2",
        () => data.externalMcp.put({ id: desk, name: "desk", url: "http://localhost:2" }, true),
      )
      assert.deepEqual(data.agents.list(), {
        [narrator]: { works: { narrate: additions } },
        [author]: { works },
      })
    } finally {
      db.close()
      data.close()
    }
  }))

test("a changed or removed companion loses its delta and receipts even after undo. A sibling keeps both", () =>
  withTempDir("companion-settings-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const db = new Database(file)
    const lib = library({ data })
    const ctx = { ports: lib.ports, surface: "http" as const }
    const id = CardId.make("book-1")
    const first = `card:${id}:one`
    const second = `card:${id}:two`
    const product = (own: WorkDelta) => ({ works: { product: own } })
    const sweep = BUILTIN_AGENTS.find((a) => a.id === "builtin:sweep")!
    const companion = (id: string) => ({ ...sweep, id, works: { product: sweep.works.product } })
    const one = companion("one"),
      two = companion("two")
    const card = { id, fiction: [], lore: [], greetings: [], guard: [], agents: [one, two] }
    const edit = async (id: string) =>
      (
        await Effect.runPromise(
          applyWrite("config.apply", ctx, {
            target: target(id),
            revision: snapshotHash(data.writes.read(target(id))!.state.value),
            changes: [{ path: "/works/product/userAdditions", to: id }],
            summary: "Keep the tone",
          }),
        )
      ).receipt
    try {
      lib.cards.install(card, { via: "file" })
      assert.deepEqual(data.agents.companions(), [{ card: id, agents: card.agents }])
      assert.deepEqual(data.writes.list("agent").slice(-2), [
        { id: first, value: {} },
        { id: second, value: {} },
      ])
      data.agents.write(first, product({ effort: "low" }))
      const a = await edit(first)
      const b = await edit(second)
      assert.deepEqual(data.agents.read(first), product({ effort: "low", userAdditions: first }))
      lib.cards.save(id, { ...card, title: "Second edition", agents: [two, one] })
      const { standing, rev } = lib.checkpoints.get("card", id)
      assert.equal(standing.status, "drifted")
      lib.checkpoints.mutate("card", id, {
        action: "revert",
        expectedWorkingHash: standing.workingHash,
        expectedAnchorHash: standing.anchorHash,
        rev,
      })
      assert.deepEqual(data.writes.receipts.get(a.id), a)
      assert.deepEqual(data.agents.read(second), product({ userAdditions: second }))
      lib.cards.edit(id, (c) => ({ ...c, agents: [{ ...one, description: "Changed" }, two] }))
      assert.deepEqual(data.agents.list(), { [second]: product({ userAdditions: second }) })
      assert.equal(data.writes.receipts.get(a.id), undefined)
      assert.equal(data.writes.blob(a.afterHash), undefined)
      assert.deepEqual(data.writes.receipts.get(b.id), b)
      const held = data.writes.read(target(first))!.held
      lib.cards.install(card, { via: "file" }, { replace: true })
      assert.throws(() => batch(db, [held]), /target changed/)
      await Effect.runPromise(undoReceipt("receipts.undo", ctx, b.id))
      assert.deepEqual(data.agents.list(), {})
      assert.ok(data.writes.receipts.get(b.id)?.undoneAt)
      data.agents.write(first, product({ userAdditions: "again" }))
      data.cards.del(id)
      assert.deepEqual(data.agents.list(), {})
      assert.deepEqual(data.agents.companions(), [])
      assert.equal(data.writes.read(target(first)), undefined)
      assert.throws(() => data.agents.write(first, product({ userAdditions: "stale" })))
      assert.deepEqual(data.writes.receipts.list({}), [])
      assert.deepEqual(db.query(`select hash from blob where ${unreachable}`).all(), [])
      assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
    } finally {
      db.close()
      data.close()
    }
  }))
