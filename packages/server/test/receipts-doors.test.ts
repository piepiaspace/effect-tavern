// The player's own doors on the catalog's writes (serve-writes.ts, cli/receipts.ts): a write through the capability
// door leaves a receipt; GET /receipts lists it with its diff, POST /receipts/:id/undo puts the setting back, a second
// undo is a conflict (409); `tavern receipts` lists and undoes on the same library with no model; a draft opens in the
// workshop as a card once.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { ROUTING_ID, snapshotHash, type ReceiptView } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import type { CardDraft } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { ROUTING, TOOL_HAT, VENDOR } from "@effect-tavern/runtime/support/chat-writes.ts"
import { run as tavernCli } from "../bin/tavern.ts"
import { libraryFile } from "../src/announce.ts"
import { open } from "../src/data.ts"
import { tavern } from "../src/tavern.ts"
import { withTempDir } from "./helpers.ts"

const cli = async (argv: string[], dir: string) => {
  let out = ""
  let err = ""
  const code = await tavernCli(argv, {
    env: { MODEL: "fake", DATA: dir },
    home: dir,
    cwd: dir,
    out: { write: (s) => void (out += s) },
    err: { write: (s) => void (err += s) },
  })
  return { code, out, err }
}

test("receipts listed and undone over HTTP and on the command line; a draft opens once", async () => {
  await withTempDir("tavern-receipts-", async (root) => {
    const dir = join(root, "library")
    mkdirSync(dir)
    const data = open(libraryFile(dir), { lock: false })
    data.providers.put(VENDOR)
    data.hats.put(TOOL_HAT)
    data.routing.write(ROUTING)
    const { handler } = tavern({ data })
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await handler(
        new Request(`http://127.0.0.1:7777${path}`, {
          method,
          ...(body !== undefined && { body: JSON.stringify(body) }),
        }),
      )
      return { status: r.status, body: await r.json() }
    }
    const read = await call("POST", "/capabilities/config.read", { ids: ["routing"] })
    assert.equal(read.status, 200, JSON.stringify(read.body))
    const applied = await call("POST", "/capabilities/config.apply", {
      target: { kind: "routing", id: ROUTING_ID },
      revision: read.body.targets[0].revision,
      changes: [{ path: "/hat", from: "relay-hat" }],
      summary: "Take the hat off",
    })
    assert.equal(applied.status, 200, JSON.stringify(applied.body))
    const listed = await call("GET", "/receipts?target=routing")
    const [view] = listed.body.receipts as ReceiptView[]
    assert.deepEqual(
      [view.receipt.id, view.standing, view.changes],
      [applied.body.receipt.id, "undoable", [{ path: "/hat", before: "relay-hat" }]],
    )
    assert.equal((await call("GET", "/receipts?target=nowhere/x")).status, 400)
    const undone = await call("POST", `/receipts/${view.receipt.id}/undo`)
    assert.equal(undone.body.standing, "undone")
    assert.deepEqual(data.routing.read(), ROUTING)
    assert.equal((await call("POST", `/receipts/${view.receipt.id}/undo`)).status, 409)

    // a draft from an outside agent, opened by the player in the workshop
    const card = {
      id: "lantern",
      title: "Lantern keeper",
      fiction: [{ id: "keeper", text: "She keeps the lamp." }],
      greetings: [],
      lore: [],
      guard: [],
    }
    const drafted = await call("POST", "/capabilities/cards.draft", { card, summary: "A lantern keeper" })
    assert.equal(drafted.body.ok, true, JSON.stringify(drafted.body))
    const draft = drafted.body.draft as CardDraft
    const shown = await call("GET", `/drafts/${draft.id}`)
    assert.equal(shown.body.card.title, "Lantern keeper")
    assert.deepEqual(
      (await call("GET", "/drafts")).body.drafts.map((d: CardDraft) => d.id),
      [draft.id],
    )
    const opened = await call("POST", `/drafts/${draft.id}/open`)
    assert.equal(opened.body.card, "lantern")
    assert.equal((await call("DELETE", `/drafts/${draft.id}`)).status, 409)
    assert.equal((await call("POST", `/drafts/${draft.id}/open`)).status, 409)
    assert.equal((await call("GET", "/drafts/d-nothing")).status, 404)

    const other = await call("POST", "/capabilities/cards.draft", {
      card: { ...card, id: "harbour" },
      summary: "By the sea",
    })
    const second = other.body.draft as CardDraft

    // a second write, then the command line on the same library: listed, undone
    const again = await call("POST", "/capabilities/config.apply", {
      target: { kind: "routing", id: ROUTING_ID },
      revision: snapshotHash(ROUTING),
      changes: [{ path: "/default/model", from: "main", to: "spare" }],
      summary: "Narrate on the spare model",
    })
    assert.equal(again.status, 200, JSON.stringify(again.body))
    data.close()
    const drafts = async (...args: string[]) => {
      const result = await cli(["drafts", ...args, "--json"], dir)
      assert.equal(result.code, 0, result.err)
      return JSON.parse(result.out)
    }
    assert.ok((await drafts("list")).some((d: CardDraft) => d.id === second.id))
    assert.equal((await drafts("view", second.id)).card.id, "harbour")
    assert.notEqual((await cli(["drafts", "drop", draft.id, "--json"], dir)).code, 0)
    assert.equal((await drafts("view", draft.id)).draft.openedCard, "lantern")
    assert.deepEqual(await drafts("drop", second.id), { ok: true })
    assert.ok(!(await drafts("list")).some((d: CardDraft) => d.id === second.id))
    const list = await cli(["receipts", "--target", "routing"], dir)
    assert.equal(list.code, 0, list.err)
    assert.match(list.out, new RegExp(`${again.body.receipt.id}.*routing.*undoable.*Narrate on the spare model`))
    assert.match(list.out, /\/default\/model: "main" -> "spare"/)
    const undo = await cli(["receipts", "undo", again.body.receipt.id, "--json"], dir)
    assert.equal(undo.code, 0, undo.err)
    assert.equal((JSON.parse(undo.out) as ReceiptView).standing, "undone")
    const failed = await cli(["receipts", "undo", again.body.receipt.id], dir)
    assert.notEqual(failed.code, 0)
  })
})
