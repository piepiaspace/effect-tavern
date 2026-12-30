import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { Effect } from "effect"
import { cardsDraftOp, cardsReadOp, draftView, openDraft } from "@effect-tavern/runtime/src/catalog/drafts.ts"
import { snapshotHash } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { applyWrite, undoReceipt } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { CardId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { TOOL_HAT, VENDOR } from "@effect-tavern/runtime/support/chat-writes.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { checkpointObject } from "../src/checkpoint.ts"
import { diagnose } from "../src/failure.ts"
import { batch } from "../src/sqlite-batch.ts"
import { holdRevision } from "../src/sqlite-writes.ts"
import { unreachable } from "../src/sqlite-queries.ts"
import { upgrade } from "../src/sqlite-schema.ts"
import { withServer, withTempDir } from "./helpers.ts"
import { asV43 } from "./v34.ts"

const id = CardId.make("night")
const card = {
  id,
  title: "Night",
  fiction: [
    { id: "one", text: "light" },
    { id: "two", text: "dark" },
  ],
  greetings: [],
  lore: [],
  guard: [],
}
const harness = (fn: (lib: ReturnType<typeof library>, db: Database, data: ReturnType<typeof open>) => Promise<void>) =>
  withTempDir("versions-", async (dir) => {
    const path = join(dir, "library.db"),
      data = open(path),
      db = new Database(path)
    try {
      const lib = library({ data })
      lib.cards.install(card, { via: "workshop" })
      await fn(lib, db, data)
      assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
      assert.deepEqual(db.query(`select hash from blob where ${unreachable}`).all(), [])
    } finally {
      db.close()
      data.close()
    }
  })
const createChat = (db: Database) =>
  StoryId.make(
    Number(db.query("insert into story(kind,updated,chat) values('chat',1,'{}') returning id").values()[0][0]),
  )
const run = Effect.runPromise
const noInstall = (): never => assert.fail("expected a shelf edit")
test("draft steps are private, bounded and collected. Revision, open and inverse undo preserve independent edits", () =>
  harness(async (lib, db, data) => {
    const conversation = createChat(db),
      ctx = { ports: lib.ports, surface: "chat" as const, conversation },
      other = { ...ctx, conversation: createChat(db) }
    const { rev } = lib.cards.whole(id)
    const original = await run(cardsReadOp.run({ card: id }, ctx))
    assert.ok("revision" in original)
    assert.equal(rev, original.revision)
    assert.equal(rev, lib.checkpoints.get("card", id).rev)
    lib.cards.save(id, { ...card, title: "new base" }, rev)
    const revision = snapshotHash(data.writes.read({ kind: "card", id })!.state.value)
    const make = async (edit: NonNullable<Parameters<typeof cardsDraftOp.run>[0]["edit"]>) => {
      const result = await run(cardsDraftOp.run({ edit, summary: "light" }, ctx))
      assert.ok(result.draft, JSON.stringify(result.diagnostics))
      return result.draft
    }
    const set = (text: string) => [{ path: "/fiction/one/text", value: text }]
    let draft = await make({ card: id, revision, set: set("0") })
    data.gc()
    assert.ok(data.writes.blob(revision))
    for (let i = 1; i <= 35; i++) draft = await make({ draft: draft.id, set: set(String(i)) })
    const list = await run(cardsReadOp.run({ draft: draft.id }, ctx))
    assert.ok("steps" in list)
    assert.equal(list.steps?.length, 32)
    assert.equal(list.steps?.[0].seq, 35)
    assert.equal("steps" in (await run(cardsReadOp.run({ draft: draft.id }, other))), false)
    const previous = await run(cardsReadOp.run({ draft: draft.id, step: 35 }, ctx))
    assert.ok("changes" in previous)
    assert.equal(previous.changes?.[0].before, "34")
    // the player edits the card, the draft is revised over that, then goes back to a step from before it
    lib.cards.save(id, { ...card, title: "moved", fiction: card.fiction.toReversed() }, revision)
    draft = await make({ draft: draft.id, set: set("36") })
    draft = await make({ draft: draft.id, step: 35 })
    const moved = lib.cards.whole(id)
    lib.cards.save(id, { ...moved.card, summary: "another edit" }, moved.rev)
    const view = await run(draftView(ctx, draft.id))
    assert.equal(view?.stale, false)
    assert.deepEqual(
      view?.changes?.map((c) => c.path),
      ["/fiction/one/text"],
    )
    const opened = await run(openDraft({ ports: ctx.ports, surface: "http" }, draft.id, noInstall))
    const receipt = opened.receipt!.receipt
    assert.equal(receipt.conversation, conversation)
    assert.equal(lib.cards.get(id).fiction[1].text, "34")
    assert.equal(data.writes.drafts.steps(draft.id).length, 0)
    assert.equal(receipt.afterHash, lib.cards.whole(id).rev)
    for (const stranger of [other, { ports: ctx.ports, surface: "mcp" as const }])
      assert.equal((await run(Effect.flip(undoReceipt("receipts.undo", stranger, receipt.id)))).code, "denied")
    lib.cards.save(id, { ...lib.cards.get(id), title: "human" }, receipt.afterHash)
    await run(undoReceipt("receipts.undo", ctx, receipt.id))
    assert.equal(lib.cards.get(id).title, "human")
    assert.equal(lib.cards.get(id).fiction[1].text, "light")
    assert.equal(lib.cards.get(id).summary, "another edit")
  }))
test("invalid merged view conditions are diagnosed and never reach the shelf", () =>
  harness(async (lib, db) => {
    const ctx = { ports: lib.ports, surface: "http" as const }
    const state = {
      schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
      initial: { n: 0 },
    }
    lib.cards.save(id, { ...card, state })
    const { draft, diagnostics } = await run(
      cardsDraftOp.run(
        {
          edit: {
            card: id,
            revision: snapshotHash(normalizedAsset("card", { ...card, state })),
            set: [
              {
                path: "/views",
                value: [
                  { id: "v", when: { path: "/n", is: 0 }, html: "<p>n</p>", script: "void tavern.current.state.n" },
                ],
              },
            ],
          },
          summary: "a view",
        },
        ctx,
      ),
    )
    assert.ok(draft, JSON.stringify(diagnostics))
    lib.cards.save(id, card)
    const view = await run(draftView(ctx, draft.id))
    assert.ok(view?.diagnostics?.some((d) => d.path.includes("views.v.when")))
    assert.ok(view?.diagnostics?.some((d) => d.path.includes("views.v.script")))
    assert.equal((await run(Effect.flip(openDraft(ctx, draft.id, noInstall)))).code, "rejected")
    assert.equal(db.query("select * from mutation_receipt").all().length, 0)
    assert.equal(lib.cards.get(id).views, undefined)
  }))
test("the start of a continuous edit chain remains reachable beyond the receipt limit", () =>
  harness(async (lib, db, data) => {
    const ctx = { ports: lib.ports, surface: "chat" as const, conversation: createChat(db) }
    const target = { kind: "persona" as const, id: PersonaId.make("author") }
    data.personas.put({ id: target.id, name: "Author", text: "first" })
    data.personas.put({ id: target.id, name: "Author", text: "0" })
    const hash = () => snapshotHash(data.writes.read(target)!.state.value)
    const start = hash()
    for (let i = 1; i <= 40; i++)
      await run(
        applyWrite("config.apply", ctx, {
          target,
          revision: hash(),
          changes: [{ path: "/text", from: String(i - 1), to: String(i) }],
          summary: "revise",
        }),
      )
    const list = data.writes.receipts.list({ target })
    assert.equal(list.length, 32)
    assert.equal(list.at(-1)?.beforeHash, start)
    assert.ok(data.writes.blob(start))
    await withServer(lib, async (base) => {
      const response = await fetch(base + "/receipts/" + list[0].id + "/undo-segment", { method: "POST" })
      assert.equal(response.status, 200, await response.text())
    })
    assert.equal(hash(), start)
    assert.ok(data.writes.receipts.list({ target }).every((r) => r.undoneAt !== undefined))
  }))
test("named anchors survive repins, restore independently and never alias the main pin", () =>
  harness(async (lib, _db, data) => {
    await withServer(lib, async (base) => {
      const uri = base + "/anchors/card/" + id
      const call = async (method: string, path = "", payload?: unknown) => {
        const response = await fetch(uri + path, {
          method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        })
        assert.equal(response.status, 200, await response.clone().text())
        return response.json()
      }
      lib.cards.save(id, { ...card, title: "milestone" })
      const { rev } = lib.cards.whole(id)
      const a = await call("POST", "", { name: "A", rev })
      const b = await call("POST", "", { name: "B", rev })
      assert.equal((await call("GET")).length, 2)
      assert.equal((await call("PATCH", "/" + a.id, { name: "edited" })).name, "edited")
      await call("DELETE", "/" + b.id)
      lib.cards.install({ ...card, title: "reinstalled" }, { via: "workshop" }, { replace: true })
      data.gc()
      assert.equal((await call("GET", "/" + a.id)).value.title, "milestone")
      await call("POST", "/" + a.id + "/restore", { rev: lib.cards.whole(id).rev })
      assert.equal(lib.cards.whole(id).rev, rev)
      assert.equal(lib.checkpoints.get("card", id).standing.status, "drifted")
      await call("DELETE", "/" + a.id)
      assert.equal(data.writes.blob(rev), undefined)
    })
  }))
test("settings PUT accepts the Catalog revision once and rejects a stale write", () =>
  harness(async (lib, _db, data) => {
    await withServer(lib, async (base) => {
      const cases = [
        ["persona", { name: "p", text: "a" }],
        ["hat", { name: "h" }],
        ["pack", { name: "p", entries: [] }],
        [
          "provider",
          { name: "v", enabled: true, defaultFormat: VENDOR.defaultFormat, endpoints: VENDOR.endpoints, models: [] },
        ],
        ["agent", { delta: {} }],
      ] as const
      data.hats.put(TOOL_HAT)
      for (const [kind, initial] of cases) {
        const target = { kind, id: kind === "agent" ? "builtin:narrator" : "test" }
        const url = `${base}/${kind}s/${target.id}`
        const send = (body: unknown) =>
          fetch(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
        const created = await send(initial)
        assert.equal(created.status, 200, await created.clone().text())
        const listing = await created.json()
        const row =
          kind === "agent"
            ? listing.agents.find((v: { definition: { id: string } }) => v.definition.id === target.id).delta
            : listing.find((v: { id: string }) => v.id === target.id)
        const catalogRev = revisionHash(data.writes.read(target)!.state.value)
        assert.equal(revisionHash(normalizedAsset(kind, row)), catalogRev, kind)
        // Provider PUT carries full connection settings (endpoints/secret/headers/proxy), so its rev hashes the full row.
        const rev = kind === "provider" ? revisionHash(row) : catalogRev
        if (kind === "agent") assert.equal((await (await fetch(url)).json()).revision, rev)
        if (kind === "provider") {
          const catalogOnly = await send({ ...initial, name: "stale-face", rev: catalogRev })
          assert.equal(catalogOnly.status, 409, await catalogOnly.text())
        }
        const changed = await send({
          ...initial,
          ...(kind === "agent" ? { delta: { works: { narrate: { hat: TOOL_HAT.id } } } } : { name: "new" }),
          rev,
        })
        assert.equal(changed.status, 200, await changed.text())
        const refused = await send({ ...initial, rev })
        assert.equal(refused.status, 409, await refused.text())
        if (kind === "agent")
          assert.deepEqual(data.agents.read(target.id), { works: { narrate: { hat: TOOL_HAT.id } } })
      }
    })
  }))
test("a write that loses its row between the check and the commit is a refreshable conflict too", () =>
  harness(async (_lib, db, data) => {
    const author = { id: PersonaId.make("author"), name: "Writer" }
    data.personas.put({ ...author, text: "old" })
    const rev = snapshotHash(data.writes.read({ kind: "persona", id: author.id })!.state.value)
    const guard = holdRevision(db, "persona", author.id, rev)
    data.personas.put({ ...author, text: "new" })
    assert.throws(
      () => batch(db, guard),
      (e) => diagnose(e).facts.code === "asset-changed" && diagnose(e).httpStatus === 409,
    )
  }))
test("v43 -> v44 pins a draft to the body its base names, in a blob or the card's row, and guesses none", () => {
  const db = new Database(":memory:")
  try {
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV43(db)
    const old = checkpointObject(card),
      next = checkpointObject(normalizedAsset("card", card))
    const { id: _, ...body } = { ...card, title: "as the shelf has it" }
    const shelved = { ...body, id }
    db.query("insert into card(id,title,json,updated) values(?,?,?,1)").run(id, body.title, JSON.stringify(body))
    db.query("insert into blob values(?,'utf8',?,?,0)").run(old.hash, old.body, old.size)
    db.query("insert into checkpoint values('card',?,?,1,7)").run(id, old.hash)
    for (const [key, base] of [
      ["bound", old.hash],
      ["lost", "f".repeat(64)],
      ["shelved", checkpointObject(shelved).hash],
    ])
      db.query(
        "insert into card_draft(id,card,hash,base_card,base_revision,summary,surface,created_at) values(?,'night',?,'night',?,'draft','http',1)",
      ).run(key, old.hash, base)
    db.query(
      "insert into mutation_receipt(id,target_kind,target_id,before_hash,after_hash,op,summary,surface,created_at) values('r','card','night',?1,?1,'edit','edited','http',2)",
    ).run(old.hash)
    upgrade(db, 43)
    assert.deepEqual(db.query("select base_hash,head_hash from card_draft order by id").values(), [
      [next.hash, next.hash],
      [null, next.hash],
      [checkpointObject(normalizedAsset("card", shelved)).hash, next.hash],
    ])
    assert.deepEqual(db.query("select hash,is_pin,origin_edited,created_at from anchor where kind='card'").values(), [
      [next.hash, 1, 1, 7],
    ])
    assert.deepEqual(db.query("select before_hash,after_hash from mutation_receipt").values(), [[next.hash, next.hash]])
    assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
    assert.deepEqual(db.query(`select hash from blob where ${unreachable}`).all(), [])
  } finally {
    db.close()
  }
})
