// A draft is its writer's to work on, through the host's doors on a real library: drafted whole, listed beside the
// shelf, read, previewed as drafted under the rows its card's id has, played by its id, revised by an edit of it (the
// revision takes its place) and withdrawn, all without a card on the shelf; once the player opens one, it is theirs.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { withServer } from "./helpers.ts"

const lamp = {
  id: "lamp",
  title: "灯铺",
  fiction: [{ id: "keeper", text: "掌柜在擦一盏铜灯。" }],
  greetings: [{ text: "铺子里只点着一盏灯。" }],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { n: { type: "integer", minimum: 0, maximum: 3 } }, required: ["n"] },
    initial: { n: 0 },
  },
  logic: "export function act(s) { return { state: { n: Math.min(3, s.n + 1) } } }",
}

const caller = (base: string) => async (name: string, input: unknown) => {
  const r = await fetch(`${base}/capabilities/${name}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  })
  // each answer is read as far as the test reads it
  return { status: r.status, body: await r.json() }
}

test("a draft is listed, read, previewed and played by its id, revised in place and withdrawn; the shelf holds none of it", async () => {
  const sandbox = await prepareBunSandbox()
  const lib = library({
    data: open(":memory:"),
    preparePure: sandbox.preparePure,
    runCodeModeEffect: sandbox.runCodeModeEffect,
  })
  await withServer(lib, async (base) => {
    const call = caller(base)
    const drafted = await call("cards.draft", { card: lamp, summary: "一间灯铺" })
    assert.equal(drafted.body.ok, true, JSON.stringify(drafted.body))
    const id: string = drafted.body.draft.id
    const listed = await call("cards.list", {})
    assert.deepEqual(listed.body, { cards: [], drafts: [{ id, card: "lamp", title: "灯铺", summary: "一间灯铺" }] })

    const read = await call("cards.read", { draft: id })
    assert.deepEqual(
      read.body.card.fiction,
      lamp.fiction.map((item) => ({ ...item, enabled: true })),
    )
    assert.deepEqual(read.body.draft, listed.body.drafts[0])
    assert.equal(read.body.revision, undefined)
    const preview = await call("prompt.preview", { draft: id, input: "我推门进去" })
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    assert.equal(preview.body.card, "lamp")
    assert.match(JSON.stringify(preview.body.messages), /掌柜在擦一盏铜灯/)
    const acted = await call("world.act", { draft: id, action: { type: "light" }, node: 0 })
    assert.equal(acted.status, 200, JSON.stringify(acted.body))
    assert.deepEqual(acted.body.state, { n: 1 })
    const both = await call("world.act", { card: "lamp", draft: id, action: { type: "light" }, node: 0 })
    assert.equal(both.status, 400)
    assert.match(both.body.message, /a card or a draft, not both/)

    // a fix is an edit of the draft, pointing into it as drafted: the new draft takes its place
    for (const path of ["/fiction/0/text", "/fiction/0"]) {
      const clash = await call("cards.draft", {
        summary: "duplicate",
        edit: {
          draft: id,
          set: [
            { path: "/fiction/keeper/text", value: "a" },
            { path, value: "b" },
          ],
        },
      })
      assert.equal(clash.status, 400)
      assert.match(clash.body.message, /named twice|lies inside/)
    }
    const revised = await call("cards.draft", {
      edit: { draft: id, set: [{ path: "/fiction/keeper/text", value: "掌柜在擦第二盏铜灯。" }] },
      summary: "掌柜擦第二盏灯",
    })
    assert.equal(revised.body.ok, true, JSON.stringify(revised.body.diagnostics))
    assert.equal(revised.body.replaced, id)
    const next: string = revised.body.draft.id
    const gone = await call("cards.read", { draft: id })
    assert.equal(gone.status, 400)
    assert.match(gone.body.message, /no draft .*: cards\.list names the drafts made here/)
    assert.match(JSON.stringify((await call("prompt.preview", { draft: next })).body.messages), /第二盏/)
    const same = await call("cards.draft", {
      edit: { draft: next, set: [{ path: "/title", value: "灯铺" }] },
      summary: "不变",
    })
    assert.deepEqual([same.body.ok, same.body.diagnostics[0].message], [false, "the edit changes nothing"])

    // an author's wish waiting for its gate is wired in place: the gate and the state it needs, the sentence kept
    const wish = { id: "oil", text: "灯油见底了。", condition: "灯点了很久以后", when: { any: [] } }
    const { state, logic: _, ...plain } = lamp
    const waiting = await call("cards.draft", {
      card: { ...plain, id: "oil-lamp", fiction: [...lamp.fiction, wish] },
      summary: "待编排",
    })
    assert.match(JSON.stringify(waiting.body.diagnostics), /unwired-condition/)
    const when = { path: "/n", op: "gte", value: 2 }
    const wired = await call("cards.draft", {
      edit: {
        draft: waiting.body.draft.id,
        set: [
          { path: "/state", value: state },
          { path: "/fiction/oil/when", value: when },
        ],
      },
      summary: "接上条件",
    })
    assert.equal(wired.body.ok, true, JSON.stringify(wired.body.diagnostics))
    assert.doesNotMatch(JSON.stringify(wired.body.diagnostics ?? []), /unwired-condition/)
    const oil = wired.body.draft.id
    // a gate whose words are lost is said, and the draft still stands
    const mute = await call("cards.draft", {
      card: { ...plain, id: "mute-lamp", state, fiction: [{ id: "oil", text: wish.text, when }] },
      summary: "没有说明",
    })
    assert.equal(mute.body.ok, true, JSON.stringify(mute.body.diagnostics))
    assert.match(JSON.stringify(mute.body.diagnostics), /missing-condition.*fiction\.oil\.condition/)
    await call("cards.discard", { draft: mute.body.draft.id })
    assert.deepEqual((await call("cards.read", { draft: oil })).body.card.fiction[1], { ...wish, when, enabled: true })
    await call("cards.discard", { draft: oil })

    const withdrawn = await call("cards.discard", { draft: next })
    assert.deepEqual(withdrawn.body, { withdrawn: next })
    assert.deepEqual((await call("cards.list", {})).body.drafts, [])
    assert.equal((await call("cards.discard", { draft: next })).status, 400)
    assert.deepEqual(lib.cards.list(), [])

    // opened, a draft is the player's card: neither revised nor withdrawn
    const kept = (await call("cards.draft", { card: lamp, summary: "一间灯铺" })).body.draft.id as string
    const opened = await fetch(`${base}/drafts/${kept}/open`, { method: "POST" })
    assert.equal(opened.status, 200, await opened.text())
    const late = await call("cards.discard", { draft: kept })
    assert.equal(late.status, 400)
    assert.match(late.body.message, /opened already, as card lamp: draft an edit of that card/)
    assert.deepEqual((await call("cards.list", {})).body.drafts[0].opened, "lamp")
  })
})
