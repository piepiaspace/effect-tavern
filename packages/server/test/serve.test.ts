import { test } from "vite-plus/test"
import {
  CardId,
  HatId,
  ModelId,
  PackId,
  PersonaId,
  ProductId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
import type { TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import type { NameTable } from "@effect-tavern/provider/src/names.ts"
import { readTurnEvents, type TurnStreamEvent } from "@effect-tavern/runtime/src/sse.ts"
type Event = TimelineEvent | Extract<RuntimeEvent, { kind: "call" }>
// The adapter on a scripted session over a real socket: an action goes in as JSON, its events come back as SSE in the
// session's order, a bad body is a 400, a bad action is an `error` event, and whether `call` events
// carry the request. `greet` opens a new root, `checkout` moves head, `drop` takes a subtree and answers with the Change.
// The turn is the story's (#116): closing the response stops nothing, GET /turn re-attaches, POST /stop stops, a busy
// story answers 409; stories of one card and of two run side by side; a story route without its story is a 404.
import { fake, fakeText } from "@effect-tavern/provider"
import { facets } from "@effect-tavern/runtime/src/assembly.ts"
import type { Event as RuntimeEvent } from "@effect-tavern/runtime/src/session.ts"
import { chat, recordingPlayer as player } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, request } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { open, type Data } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { app, listen } from "../src/listener.ts"
import { shelf } from "../src/shelf.ts"
import { tavern } from "../src/tavern.ts"
import { openLogbook } from "../src/logbook.ts"
import { memoryScreen } from "../src/term/index.ts"
import { node } from "../src/wire.ts"
import { parseSse, wired, withServer } from "./helpers.ts"
import { normalizedAsset } from "@effect-tavern/runtime/src/storage.ts"
import { APP_DEFAULT_RECENT_TOKENS, windowBudget } from "@effect-tavern/runtime/src/budget.ts"

// the localhost upstreams below stay off a shell proxy: through one, a refused socket comes back as the proxy's 502
process.env.NO_PROXY = "localhost,127.0.0.1"

const canned = { options: ["A", "B", "C", "D"], state: { scene: { place: "P", present: [] } } }
const scripted = fake((o) => {
  const doc = readStage(o)
  const lastUser = o.prompt.findLast((m) => m.role === "user")
  return doc.phase === "narrate" && lastUser && /slow/.test(fakeText(lastUser))
    ? { text: "hello world ".repeat(20), delay: 20 }
    : defaultAnswer(doc, canned)
})
const model = () => scripted
/** `data` with `cards` on its shelf: a test installs what it plays, the program comes with none. Its default pack is
 *  the recording one (notes on). */
const stocked = (data: Data, ...cards: Card[]) => {
  for (const c of cards) shelf(data).install(c, { via: "file" }, { replace: true })
  data.packs.put(player.pack!)
  return data
}
const cardTheater = { id: ProductId.make("aside"), text: "Card theater.", on: false }
const shared = stocked(open(":memory:"), {
  ...chat,
  greetings: [{ text: "G" }],
  lexicon: [{ id: "ban", pattern: "CARD-BAN" }],
  theaters: [cardTheater],
})
const lib = library({
  data: shared,
  model,
})

test("a new story takes the default pack of the moment, and an earlier one keeps its own", () => {
  const data = open(":memory:")
  const lib = library({ data, model })
  const card = lib.cards.create()
  const first = lib.stories.create(card.id)
  lib.packs.put({ id: "new", name: "New default", default: true })
  const second = lib.stories.create(card.id)
  assert.deepEqual(
    [first, second].map((s) => data.stories.get(s)?.pack),
    ["starter", "new"],
  )
  data.close()
})

test("Installation-level checkpoints through the wire, without a story header", async () => {
  const data = open(":memory:")
  const l = library({ data, model })
  const wire = handle(l)
  const endpoint = (kind: string, id: string, body?: unknown) =>
    wire(
      new Request(
        `http://localhost/checkpoints/${kind}/${id}`,
        body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
      ),
    )
  const get = async (kind: string, id: string) => {
    const r = await endpoint(kind, id)
    assert.equal(r.status, 200)
    return r.json()
  }
  const mutation = (action: string, s: Awaited<ReturnType<typeof get>>) => ({
    action,
    expectedWorkingHash: s.standing.workingHash ?? s.standing.hash,
    expectedAnchorHash: s.standing.anchorHash ?? s.standing.hash,
    rev: s.rev,
  })
  const apply = async (kind: string, id: string, action: string) => {
    const r = await endpoint(kind, id, mutation(action, await get(kind, id)))
    assert.equal(r.status, 200, await r.clone().text())
    const status = await r.json()
    assert.equal(status.standing.status, "clean")
    assert.deepEqual(status, await get(kind, id))
    return status
  }
  assert.equal((await endpoint("bad", "id")).status, 400)
  assert.equal((await endpoint("hat", "missing")).status, 404)
  assert.equal((await endpoint("hat", "id", {})).status, 400)
  const unsupported = await wire(new Request("http://localhost/checkpoints/hat/id", { method: "DELETE" }))
  assert.equal(unsupported.status, 404)
  assert.deepEqual(await unsupported.json(), { code: "not-found", message: "not found" })

  const card = l.cards.install(chat, { via: "file" })
  const id = card.id
  const editCard = (title: string) => {
    const whole = l.cards.whole(id)
    l.cards.save(id, { ...whole.card, title }, whole.rev)
  }
  const original = l.cards.whole(id).card
  editCard("Draft")
  const revision = await get("card", id)
  assert.equal(revision.rev, l.cards.whole(id).rev)
  const stale = await endpoint("card", id, { ...mutation("pin", revision), rev: "old" })
  assert.equal(stale.status, 409)
  assert.equal((await stale.json()).rev, revision.rev)
  await apply("card", id, "revert")
  assert.deepEqual(l.cards.get(id), normalizedAsset("card", original))
  assert.equal(l.cards.list().find((c) => c.id === id)?.origin.edited, undefined)
  editCard("Accepted")
  await apply("card", id, "pin")
  editCard("Discard")
  const story = l.stories.create(id)
  const session = l.session(story)
  await apply("card", id, "revert")
  assert.equal(l.cards.get(id).title, "Accepted")
  assert.equal(l.cards.list().find((c) => c.id === id)?.origin.edited, true)
  assert.equal(l.session(story), session) // a revert moves no session: its next read is on the reverted card
  assert.equal(l.session(story).meta.title, "Accepted")

  // A fifth disabled perspective, an unknown tag, or two active entries in one palette group is rejected before storage.
  for (const [entries, code] of [
    [
      Array.from({ length: 5 }, (_, n) => ({ id: String(n), tag: "perspective", enabled: false, text: "Text" })),
      "pack-palette-full",
    ],
    [[{ id: "0", tag: "custom", enabled: false, text: "Text" }], "pack-palette-tag"],
    [
      [
        { id: "0", tag: "perspective", text: "First" },
        { id: "1", tag: "perspective", text: "Second" },
      ],
      "pack-palette-active",
    ],
  ] as const) {
    const response = await wire(
      new Request("http://localhost/packs/rejected", {
        method: "PUT",
        body: JSON.stringify({ name: "Rejected", entries }),
      }),
    )
    assert.equal(response.status, 400)
    assert.equal((await response.json()).code, code)
    assert.equal(data.packs.get("rejected"), undefined)
  }
  // Palette entries are chosen per story (never mutating the master pack via toggle).
  l.packs.put({
    id: "exclusive",
    name: "Exclusive",
    entries: [
      { id: "p1", tag: "perspective", text: "First" },
      { id: "p2", tag: "perspective", text: "Second", enabled: false },
      { id: "e1", tag: "echo", text: "Echo" },
    ],
  })
  assert.equal(
    (
      await wire(
        new Request("http://localhost/packs/exclusive/toggle", {
          method: "PUT",
          body: JSON.stringify({ kind: "entries", id: "p2", enabled: true }),
        }),
      )
    ).status,
    404,
  )
  l.packs.del("exclusive")
  l.packs.put({ id: "p", name: "First", default: true })
  l.personas.put({ id: PersonaId.make("who"), name: "Old", text: "First", default: true })
  l.packs.put({ id: "p", name: "Second", default: false })
  l.personas.put({ id: PersonaId.make("who"), name: "New", text: "Second", default: false })
  await apply("pack", "p", "revert")
  await apply("persona", "who", "revert")
  assert.equal(data.packs.default(), null)
  assert.equal(data.personas.fallback(), null)
  assert.equal(data.packs.list().find((p) => p.id === "p")?.name, "First")
  assert.deepEqual(data.personas.list(), [{ id: "who", name: "Old", text: "First" }])
  l.packs.put({ id: "p", name: "Second", entries: [{ id: "line", text: "P", activation: "always" }] })
  l.locals.write(id, { tags: ["shelf"] })
  const a = l.stories.create(id),
    b = l.stories.create(id)
  for (const story of [a, b]) l.stories.patch(story, { pack: PackId.make("p") })
  const copy = l.packs.fork("p")
  assert.equal(l.view(id, a).choices.pack, "p")
  l.stories.patch(a, { pack: copy.id })
  l.packs.put({ ...copy, entries: [{ id: "line", text: "P2", activation: "always" }] })
  assert.equal(l.checkpoints.get("pack", copy.id).standing.status, "drifted")
  await apply("pack", "p", "revert")
  assert.equal(l.view(id, b).choices.pack, "p")
  l.packs.del("p")
  assert.equal(l.view(id, b).choices.pack, null)
  assert.deepEqual(l.locals.read(id), { card: id, name: id, id: "local", tags: ["shelf"] })
  l.hats.put({ id: HatId.make("h"), name: "First" })
  const initial = await get("hat", "h")
  assert.equal(initial.standing.updatedAt, null)
  assert.deepEqual(await apply("hat", "h", "pin"), initial)
  assert.deepEqual(await apply("hat", "h", "revert"), initial)
  l.hats.put({ id: HatId.make("h"), name: "稿一" })
  assert.equal((await get("hat", "h")).standing.status, "drifted")
  l.hats.put({ id: HatId.make("h"), name: "First" })
  assert.deepEqual(await get("hat", "h"), initial)
  l.hats.put({ id: HatId.make("h"), name: "Second" })
  l.hats.put({ id: HatId.make("other"), name: "First" })
  const before = await get("hat", "h")
  const taken = await endpoint("hat", "h", mutation("revert", before))
  assert.equal(taken.status, 409)
  assert.deepEqual((await taken.json()).conflict, { reason: "hat-name-taken", name: "First", takenByHatId: "other" })
  assert.deepEqual(await get("hat", "h"), before)
  l.hats.del("other")
  await apply("hat", "h", "revert")
  l.hats.put({ id: HatId.make("h"), name: "Second" })
  const accepted = await apply("hat", "h", "pin")
  assert.equal(typeof accepted.standing.updatedAt, "number")
  assert.deepEqual(await apply("hat", "h", "pin"), accepted)
  assert.deepEqual(await apply("hat", "h", "revert"), accepted)
  const stalePin = await endpoint("hat", "h", mutation("pin", before))
  assert.equal(stalePin.status, 409)
  assert.equal((await stalePin.json()).code, "checkpoint-changed")
  l.cards.remove(id)
  assert.ok((await endpoint("local", id)).status >= 400)
  data.close()
})

const sse = (text: string) => parseSse<Event & { message?: string; code?: string }>(text)
const lastChange = (evs: ReturnType<typeof sse>) =>
  evs.findLast((e) => e.event === "change")!.data as Extract<Event, { kind: "change" }>

test("the HTTP API over a real listener", () =>
  withServer(lib, async (base) => {
    // the story this client is on, as the client's `stories.current`: the newest, a new one on the first run
    let story = lib.stories.list()[0]?.id ?? lib.stories.create(chat.id)
    const fetch = (url: string, init: RequestInit = {}) =>
      globalThis.fetch(url, { ...init, headers: { "x-tavern-story": String(story) } })
    const post = (v: unknown, signal?: AbortSignal) => fetch(base, { method: "POST", body: JSON.stringify(v), signal })
    assert.equal((await globalThis.fetch(`${base}/nodes`)).status, 404) // a story route names its story
    assert.deepEqual(
      await (await fetch(`${base}/nodes`)).json(),
      wired({ ...lib.session(story).timeline(), revision: lib.session(story).revision() }),
    )
    const painted = ((await (await fetch(`${base}/nodes`)).json()) as { revision: string }).revision
    const about = (await (await fetch(`${base}/card`)).json()) as Record<string, unknown>
    assert.equal(about["pov"], undefined) // undeclared = act
    // the card's projection: the openings whole, the fiction without its text, the guard and lore as counts
    assert.deepEqual(
      [about["greetings"], about["guard"], about["lore"], about["fiction"]],
      [
        [{ text: "G" }],
        0,
        { entries: 0, layers: 0 },
        [
          { id: "host", label: "角色" },
          { id: "host-guarded", label: "角色（戒备）", when: { path: "bond", op: "lt", value: 8 } },
          { id: "host-open", label: "角色（信任）", when: { path: "bond", op: "gte", value: 8 } },
          { id: "style", label: "文风" },
        ],
      ],
    )

    assert.ok(JSON.stringify(about).includes("CARD-BAN")) // a card's lexicon entry goes whole: a ban is a prompt, to a player too
    // The card page receives resolved theater bodies, including the card's own.
    assert.deepEqual(
      [about["local"], (about["choices"] as { pack: string | null }).pack],
      [{ id: "local", name: chat.id, card: chat.id }, "starter"],
    )
    const merged = about["layer"] as {
      theaters: { id: string; from: string; text: string }[]
      entries: { from: string; text: string }[]
    }
    assert.ok(merged.entries.some((f) => f.from === "starter" && f.text))
    assert.equal(merged.theaters.find((p) => p.from === "card" && p.id === "aside")?.text, cardTheater.text)

    for (const [op, payload] of [
      ["compile", {}],
      ["sort", {}],
      ["review", {}],
      ["compile", { card: chat, select: ["absent"], intent: "revise" }],
    ] as const) {
      const invalid = await fetch(base + "/author/" + op, { method: "POST", body: JSON.stringify(payload) })
      assert.equal(invalid.status, 400)
      assert.equal((await invalid.json()).code, "rejected")
    }

    // the local row: read whole, replaced whole, its card the URL's; the card follows at once, a bad body is a 400
    const local = (v?: unknown, card = chat.id) =>
      fetch(`${base}/cards/${card}/local`, v === undefined ? {} : { method: "PUT", body: JSON.stringify(v) })
    assert.deepEqual(await (await local()).json(), { id: "local", name: chat.id, card: chat.id })
    // every card's row in one answer, keyed by card: what the per-card read answers, a card with no row on its default
    const locals = async () => (await (await fetch(`${base}/locals`)).json()) as Record<string, unknown>
    assert.deepEqual(await locals(), { [chat.id]: { id: "local", name: chat.id, card: chat.id } })
    const setting = (field: string, value: object) =>
      fetch(`${base}/cards/${chat.id}/local/${field}`, { method: "PUT", body: JSON.stringify(value) })
    const savedLocal = await local({ tags: ["shelf"] })
    assert.deepEqual(await savedLocal.json(), {
      id: "local",
      name: chat.id,
      card: chat.id,
      tags: ["shelf"],
    })
    assert.equal((await setting("names", { names: { place: "渡口" } })).status, 404)
    assert.equal((await setting("pack", { pack: null })).status, 404)
    const shelved = ((await (await fetch(`${base}/cards`)).json()) as { id: string }[]).map((c) => c.id)
    const batch = await locals()
    assert.deepEqual(Object.keys(batch), shelved)
    for (const id of shelved) assert.deepEqual(batch[id], await (await local(undefined, CardId.make(id))).json())
    assert.deepEqual((batch[chat.id] as { tags: string[] }).tags, ["shelf"])
    assert.equal((await fetch(`${base}/locals`, { method: "PUT", body: "{}" })).status, 404) // read-only: rows are written a card at a time
    assert.equal((await local({ tags: "no" })).status, 400)
    assert.equal((await local(undefined, CardId.make("none"))).status, 404)
    assert.equal((await local({}, CardId.make("none"))).status, 404)
    assert.equal((await local({})).status, 200)

    const r = await post({ kind: "advance", parent: null, input: { text: "hi" } })
    assert.equal(r.headers.get("content-type"), "text/event-stream")
    const evs = sse(await r.text())
    assert.deepEqual(
      evs.map((e) => e.event).filter((event, i) => event !== evs[i - 1]?.event),
      // the node written pending before the first call, then with its prose, then its record, then synced summary
      ["run", "plan", "change", "stage", "delta", "change", "stage", "change", "synced"],
    )
    assert.equal(
      evs
        .flatMap(({ data }) => (data.kind === "delta" && data.part.type === "text-delta" ? [data.part.text] : []))
        .join(""),
      "hello world",
    )
    const node = (evs.findLast((e) => e.event === "change")!.data as Extract<Event, { kind: "change" }>).node!
    assert.equal(node.input.text, "hi")
    assert.deepEqual(node, wired(lib.session(story).timelineNode(node.id))) // the wire carries the projection whole
    assert.equal(lib.session(story).log.head, node.id)
    const headAfterAct = lib.session(story).log.head
    const stale = await post({ kind: "act", action: { type: "tick" }, expectedRevision: painted })
    assert.equal(stale.status, 409)
    const refusal = (await stale.json()) as { code: string; revision: string }
    assert.equal(refusal.code, "stale-revision")
    assert.equal(refusal.revision, lib.session(story).revision())
    assert.equal(lib.session(story).log.head, headAfterAct)
    const absent = await fetch(base + "/context?node=999999")
    assert.equal(absent.status, 404)
    assert.equal((await absent.json()).message, "no node 999999")
    const context = await (await fetch(`${base}/context?node=${node.id}`)).json()
    assert.equal(context.state.scene.place, "P")
    assert.deepEqual(context, wired(lib.session(story).activeContext(node.id)))
    assert.ok(!("world" in node))
    // the trace stays on the server, by node, stripped the same way as the stream; every call carries its duration
    const calls = (await (await fetch(`${base}/nodes/${node.id}/trace`)).json()) as Extract<
      RuntimeEvent,
      { kind: "call" }
    >[]
    assert.deepEqual(
      calls.map((c) => c.msgs.length > 0),
      [true, true, true],
    )
    assert.ok(calls.every((c) => c.ms >= 0))
    assert.ok(calls.some((c) => c.phase === "record" && c.execution === "agent" && !c.fault))
    assert.equal((await fetch(`${base}/calls`)).status, 404)
    const detail = await (await fetch(`${base}/nodes/${node.id}/detail`)).json()
    assert.deepEqual(detail, wired(lib.session(story).detail(node.id)))
    for (const key of ["turn", "state", "changes", "delivered", "playerCatalog"]) assert.ok(!(key in node), key)
    for (const e of evs.filter((e) => e.event === "change")) {
      const n = (e.data as Extract<Event, { kind: "change" }>).node
      if (n) assert.ok(!("turn" in n) && !("state" in n))
    }
    assert.equal((await fetch(`${base}/nodes/99999/detail`)).status, 404)
    assert.equal((await fetch(`${base}/nodes/99999/trace`)).status, 404)

    // an option sent as the next act under its node (the client fills the box; there is no pick action)
    const picked = sse(await (await post({ kind: "advance", parent: node.id, input: { text: "B" } })).text())
    assert.equal(lastChange(picked).node!.input.text, "B")
    const childId = lastChange(picked).node!.id
    const adjusted = sse(
      await (
        await post({ kind: "setField", node: node.id, patches: [{ op: "replace", path: "/bond", value: 3 }] })
      ).text(),
    )
    const update = lastChange(adjusted)
    assert.ok(update.updated?.some((n) => n.id === childId))
    assert.ok(update.updated?.every((n) => !("turn" in n) && !("state" in n)))

    const repaired = sse(
      await (
        await post({
          kind: "setField",
          node: node.id,
          patches: [{ op: "replace", path: "/scene/place", value: "corrected" }],
        })
      ).text(),
    )
    const repair = lastChange(repaired)
    assert.ok(repair.updated?.some((n) => n.id === childId))
    const corrected = await (await fetch(`${base}/nodes/${node.id}/detail`)).json()
    assert.deepEqual(corrected.patches.at(-1), { op: "replace", path: "/scene/place", value: "corrected" })

    // Closing the response stops nothing: the turn runs on into a normal node. While it runs, every action on the
    // story is a 409, a synchronous one and a node dropped too, and its row says where it is; GET /turn picks it up
    // (`attach`: the phase and the draft so far, then the live events to the node) and, once idle, answers 204.
    const until = async (res: Response, re: RegExp) => {
      const reader = res.body!.getReader()
      let got = ""
      while (!re.test(got)) got += new TextDecoder().decode((await reader.read()).value)
      return { reader, got }
    }
    const rest = async ({ reader, got }: { reader: ReadableStreamDefaultReader<Uint8Array>; got: string }) => {
      for (let r = await reader.read(); !r.done; r = await reader.read()) got += new TextDecoder().decode(r.value)
      return sse(got)
    }
    const ac = new AbortController()
    await until(await post({ kind: "advance", parent: null, input: { text: "slow" } }, ac.signal), /event: delta/)
    ac.abort()
    const refused = await post({ kind: "advance", input: { text: "no" } })
    assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [409, "busy"])
    assert.equal((await post({ kind: "checkout", node: null })).status, 409)
    assert.equal((await post({ kind: "drop", node: node.id })).status, 409)
    assert.equal((await fetch(`${base}/stories/${story}`, { method: "DELETE" })).status, 409)
    const rows = (await (await fetch(`${base}/stories`)).json()) as { stories: { id: number; busy: string | null }[] }
    assert.equal(rows.stories.find((s) => s.id === story)!.busy, "narrate")
    const attached = sse(await (await fetch(`${base}/turn`)).text())
    const snap = attached[0].data as unknown as {
      phase: string
      draft: { parent: null; input: unknown; text: string }
    }
    assert.deepEqual(
      [attached[0].event, snap.phase, snap.draft.parent, snap.draft.input, snap.draft.text.length > 0],
      ["attach", "narrate", null, { text: "slow" }, true],
    )
    const finished = lastChange(attached).node!
    assert.deepEqual([finished.input.text, finished.proseStatus, finished.prose.length], ["slow", "generated", 240])
    assert.equal((await fetch(`${base}/turn`)).status, 204)

    // POST /stop after the first character: the prose halts and the same stream carries the `stopped` node to its end
    const cut = await until(await post({ kind: "advance", parent: null, input: { text: "slow" } }), /event: delta/)
    assert.deepEqual(await (await fetch(`${base}/stop`, { method: "POST" })).json(), { stopped: "halted" })
    const stopped = lastChange(await rest(cut)).node!
    const kept = stopped.prose
    assert.deepEqual(
      [stopped.input.text, stopped.proseStatus, kept.length > 0 && kept.length < 240],
      ["slow", "stopped", true],
    )
    assert.deepEqual(await (await fetch(`${base}/stop`, { method: "POST" })).json(), { stopped: null })
    assert.equal(
      ((await (await fetch(`${base}/nodes`)).json()) as { nodes: unknown[] }).nodes.length,
      lib.session(story).log.nodes.size,
    )

    const before = await (await fetch(base + "/nodes")).json()
    for (const invalid of ["pack:", "pack:a#b#c"]) {
      for (const action of [
        { kind: "advance", parent: node.id },
        { kind: "edit", node: node.id },
      ]) {
        const res = await post({ ...action, input: { text: "edit", invoke: [invalid] } })
        assert.equal(res.status, 400)
        assert.equal((await res.json()).code, "rejected")
      }
    }
    for (const stages of [{ record: "agent" }, { lookup: "direct" }, { narrate: "off" }]) {
      const res = await post({ kind: "advance", input: { text: "invalid policy" }, stages })
      assert.equal(res.status, 400, JSON.stringify(stages))
    }
    assert.deepEqual(await (await fetch(base + "/nodes")).json(), before)
    for (const path of ["/checkpoints/persona/%20x%20"]) {
      const response = await fetch(base + path)
      assert.equal(response.status, 400)
    }
    for (const path of ["/cards/x/toggle", "/packs/x/toggle"]) {
      const response = await fetch(base + path, { method: "PUT", body: "{}" })
      assert.equal(response.status, 404)
    }
    const bad = await post({ kind: "fly" })
    assert.equal(bad.status, 400)
    assert.equal((await post("{")).status, 400)

    const err = sse(
      await (
        await post({ kind: "setField", node: node.id, patches: [{ op: "replace", path: "/x", value: 1 }] })
      ).text(),
    )
    // its run named, then the refusal
    assert.deepEqual([err.length, err[0].event, err[1].event, err[1].data.code], [2, "run", "error", "rejected"])
    assert.ok(err[1].data.message)
    const orphan = sse(await (await post({ kind: "advance", parent: 99, input: { text: "hi" } })).text())
    assert.deepEqual(
      [orphan.length, orphan[1].event, orphan[1].data.code, orphan[1].data.message],
      [2, "error", "rejected", "no node 99"],
    )

    // a new thread is a greeting root; dropping a root takes its subtree, the trace with it, and ids never come back
    const greeted = sse(await (await post({ kind: "greet" })).text())
    const g = lastChange(greeted).node!
    assert.deepEqual([g.parent, g.input.text, g.prose], [null, "", "G"])
    const noSuch = sse(await (await post({ kind: "greet", greeting: 3 })).text())
    assert.deepEqual([noSuch.length, noSuch[1].event], [2, "error"])
    const tree = [...lib.session(story).log.nodes.keys()]
    // checkout: head to a version's newest leaf (its follow-up comes back); act without a parent lands under head
    const back = sse(await (await post({ kind: "checkout", node: node.id })).text())
    const moved = lastChange(back)
    assert.deepEqual(moved, { kind: "change", head: node.id + 1, revision: moved.revision }) // "hi" → its child "B"
    // the story stands at the revision its last change carried (GET /nodes)
    assert.equal(((await (await fetch(`${base}/nodes`)).json()) as { revision: string }).revision, moved.revision)
    const under = sse(await (await post({ kind: "advance", input: { text: "under head" } })).text())
    const u = lastChange(under).node!
    assert.deepEqual([u.parent, lib.session(story).log.head], [node.id + 1, u.id])
    assert.ok(lib.calls(story).get(node.id).length > 0)
    const c = lastChange(sse(await (await post({ kind: "drop", node: node.id })).text())) as unknown as {
      dropped: number[]
      head: number | null
    }
    assert.deepEqual(
      [c.dropped, c.head],
      [[node.id, node.id + 1, u.id], Math.max(...tree.filter((id) => id !== node.id && id !== node.id + 1))],
    ) // head was inside: the newest survivor
    assert.equal(lib.calls(story).get(node.id).length, 0)
    assert.equal((await fetch(`${base}/nodes/${node.id}/trace`)).status, 404)
    const gone = sse(await (await post({ kind: "drop", node: node.id })).text()).at(-1)!
    assert.deepEqual([gone.event, gone.data.code], ["error", "rejected"])
    const again = sse(await (await post({ kind: "advance", parent: null, input: { text: "hi" } })).text())
    assert.equal(lastChange(again).node!.id, u.id + 1) // one past every id ever handed out, the dropped tail's included

    // The library on the wire. A persona is the player's, picked per card on the local row: the pick puts its text in
    // the narrator's head (seen when inspecting) from the next request on, an edit of the persona too, no new story;
    // deleting it drops the pick. A new story opens empty; switching back finds the first story's nodes; a story that is
    // not there is a 404.
    const first = story
    const persona = (id: string, v?: unknown) =>
      fetch(`${base}/personas/${id}`, {
        method: v === undefined ? "DELETE" : "PUT",
        body: v === undefined ? undefined : JSON.stringify(v),
      })
    const monk = { id: "monk", name: "行脚僧", text: "你是路过的行脚僧。", default: true } // the first: the default
    assert.deepEqual(await (await persona("monk", { name: monk.name, text: monk.text })).json(), [monk])
    assert.equal((await persona("monk", { name: 1 })).status, 400)
    for (const name of ["a\nb", "{{user}}"]) assert.equal((await persona("bad", { name, text: "" })).status, 400)
    assert.equal((await persona("empty", { name: "", text: "" })).status, 200)
    await persona("empty")
    assert.deepEqual(await (await fetch(`${base}/personas`)).json(), [monk])
    const opened = (await (
      await fetch(`${base}/stories`, {
        method: "POST",
        body: JSON.stringify({ card: chat.id, choices: { persona: { kind: "persona", id: "monk" } } }),
      })
    ).json()) as {
      current: number
      stories: { id: number }[]
    }
    assert.deepEqual([opened.current !== first, opened.stories.length], [true, 2])
    story = StoryId.make(opened.current) // the client adopts what the listing names
    assert.deepEqual(((await (await fetch(`${base}/nodes`)).json()) as { nodes: unknown[] }).nodes, [])
    const headOf = async (text: string) => {
      const got = sse(await (await post({ kind: "advance", parent: null, input: { text } })).text())
      const id = lastChange(got).node!.id
      const trace = (await (await fetch(`${base}/nodes/${id}/trace`)).json()) as Extract<
        RuntimeEvent,
        { kind: "call" }
      >[]
      return JSON.stringify(trace[0].msgs)
    }
    assert.ok((await headOf("who am i")).includes(monk.text))
    await persona("monk", { name: monk.name, text: "你是还俗的武僧。" })
    assert.ok((await headOf("and now")).includes("你是还俗的武僧。")) // the edit is in force, same story
    const listed = (await (await fetch(`${base}/stories`)).json()) as { stories: { turns: number }[] }
    assert.equal(listed.stories[0].turns, 1) // two roots (parent: null): the head's line holds one turn
    // Two clients on two stories: each request is on the story its header names, and neither moves the other.
    const on = (id: number) => ({ headers: { "x-tavern-story": String(id) } })
    const sizeOn = async (id: number) =>
      ((await (await globalThis.fetch(`${base}/nodes`, on(id))).json()) as { nodes: unknown[] }).nodes.length
    assert.deepEqual(
      [await sizeOn(first), await sizeOn(opened.current), await sizeOn(first)],
      [lib.session(first).log.nodes.size, 2, lib.session(first).log.nodes.size],
    )
    assert.ok(lib.session(first).log.nodes.size > 2)
    assert.equal(
      (
        (await (
          await fetch(`${base}/stories/${first}`, { method: "PUT", body: JSON.stringify({ open: true }) })
        ).json()) as {
          current: number
        }
      ).current,
      first,
    )
    story = first
    assert.equal(
      ((await (await fetch(`${base}/nodes`)).json()) as { nodes: unknown[] }).nodes.length,
      lib.session(first).log.nodes.size,
    )
    assert.equal(
      (await fetch(`${base}/stories/999`, { method: "PUT", body: JSON.stringify({ open: true }) })).status,
      404,
    )
    const left = (await (await fetch(`${base}/stories/${opened.current}`, { method: "DELETE" })).json()) as {
      current: number
      stories: unknown[]
    }
    assert.deepEqual([left.current, left.stories.length], [first, 1])
    // A client still naming the deleted story: its story routes are a 404, and the listing puts it on the newest.
    assert.equal((await globalThis.fetch(`${base}/nodes`, on(opened.current))).status, 404)
    assert.equal(
      ((await (await globalThis.fetch(`${base}/stories`, on(opened.current))).json()) as { current: number }).current,
      first,
    )
    // A row has no name until the player titles it, and a greeting is not a turn: the first player line is, and its
    // input is the row's `last`. A title is the player's: blank clears it, and a rename never moves `updated`; a star
    // is the same kind of write. The search finds the line in the player's line or the prose, numbered by turn; the
    // exports are attachments named by the title. A batch delete takes this card's own among the ids, in one go.
    type Row = {
      id: number
      title: string | null
      starred: boolean
      turns: number
      updated: number
      last: { text: string; note?: string } | null
    }
    story = StoryId.make(
      (
        (await (
          await fetch(`${base}/stories`, { method: "POST", body: JSON.stringify({ card: chat.id }) })
        ).json()) as {
          current: number
        }
      ).current,
    )
    // a read is the listing's row; a write (`PATCH /stories/:id`) answers the one row alone
    const row = async (init?: RequestInit): Promise<Row> =>
      init
        ? ((await (await fetch(`${base}/stories/${story}`, init)).json()) as { story: Row }).story
        : ((await (await fetch(`${base}/stories`)).json()) as { stories: Row[] }).stories.find((s) => s.id === story)!
    await (await post({ kind: "greet" })).text()
    const fresh = await row()
    assert.deepEqual(
      [fresh.title, fresh.starred, fresh.turns, fresh.last, "opening" in fresh],
      [null, false, 0, null, false],
    )
    await (await post({ kind: "advance", input: { text: "onward" } })).text() // the stream read to its end: the turn is saved
    const acted = await row()
    assert.deepEqual([acted.turns, acted.last], [1, { text: "onward" }])
    const named = await row({ method: "PATCH", body: JSON.stringify({ title: "  竹林夜话 " }) })
    assert.deepEqual([named.title, named.updated], ["竹林夜话", acted.updated])
    assert.equal((await fetch(`${base}/stories/${story}`, { method: "PATCH", body: '{"title":1}' })).status, 400)
    const starred = await row({ method: "PATCH", body: JSON.stringify({ starred: true }) })
    assert.deepEqual([starred.title, starred.starred, starred.updated], ["竹林夜话", true, acted.updated])
    assert.equal((await fetch(`${base}/stories/${story}`, { method: "PATCH", body: '{"starred":"yes"}' })).status, 400)
    await persona("nun", { name: "尼姑", text: "" })
    const onNun = (await row({
      method: "PATCH",
      body: JSON.stringify({ persona: { kind: "persona", id: "nun" } }),
    })) as Row & {
      choices: { persona: unknown }
    }
    assert.deepEqual([onNun.choices.persona, onNun.updated], [{ kind: "persona", id: "nun" }, acted.updated]) // this story's alone, like a star
    const search = async (q: string, card?: string) => {
      const qs = new URLSearchParams({ q, ...(card !== undefined && { card }) })
      return (await (await fetch(`${base}/stories/search?${qs}`)).json()) as unknown[]
    }
    assert.deepEqual(await search("onward"), [{ id: story, turn: 1, kind: "input", text: "onward", count: 1 }])
    assert.deepEqual(await search("onward", chat.id), [{ id: story, turn: 1, kind: "input", text: "onward", count: 1 }])
    assert.deepEqual(await search("onward", "other-card"), [])
    assert.deepEqual(
      (await search("HELLO")).map((h) => (h as { id: number; kind: string }).kind), // the prose, ASCII case folded
      ["reply", "reply"], // this story's turn and the first story's (the fake answers every act with "hello world")
    )
    assert.deepEqual([await search(""), await search("nowhere")], [[], []])
    const md = await fetch(`${base}/stories/${story}/export.md`)
    assert.deepEqual(
      [md.headers.get("content-type"), md.headers.get("content-disposition")],
      [
        "text/markdown; charset=utf-8",
        `attachment; filename="____.md"; filename*=UTF-8''${encodeURIComponent("竹林夜话.md")}`,
      ],
    )
    const reading = await md.text()
    assert.ok(reading.startsWith("# 竹林夜话\n\n") && reading.includes("\n\nG\n\n> onward\n\nhello world\n"), reading)
    const backup = await fetch(`${base}/stories/${story}/export.json`)
    assert.equal(backup.headers.get("content-type"), "application/json")
    const saved = (await backup.json()) as { format: string; story: { title: string }; snapshot: { nodes: unknown[] } }
    assert.deepEqual(
      [saved.format, saved.story.title, saved.snapshot.nodes.length],
      ["effect-tavern/story", "竹林夜话", 2],
    )
    assert.equal((await fetch(`${base}/stories/999/export.md`)).status, 404)
    assert.equal((await row({ method: "PATCH", body: JSON.stringify({ title: "" }) })).title, null)
    // `PUT` is the session actions alone, each requested alone; metadata is `PATCH`'s, and a stranger is a 404
    for (const body of [{ title: "x" }, { open: true, title: "x" }, {}])
      assert.equal(
        (await fetch(`${base}/stories/${story}`, { method: "PUT", body: JSON.stringify(body) })).status,
        400,
        JSON.stringify(body),
      )
    assert.equal((await fetch(`${base}/stories/${story}`, { method: "PATCH", body: '{"open":true}' })).status, 400)
    const stranger = await fetch(`${base}/stories/999`, { method: "PATCH", body: JSON.stringify({ starred: true }) })
    assert.deepEqual([stranger.status, ((await stranger.json()) as { code: string }).code], [404, "not-found"])
    {
      const make = async () =>
        (
          (await (
            await fetch(`${base}/stories`, { method: "POST", body: JSON.stringify({ card: chat.id }) })
          ).json()) as { current: number }
        ).current
      const [x, y] = [await make(), await make()]
      const batch = (ids: unknown) => fetch(`${base}/stories`, { method: "DELETE", body: JSON.stringify({ ids }) })
      assert.equal((await batch("x")).status, 400)
      const after = (await (await batch([x, y, 999])).json()) as { current: number; stories: { id: number }[] }
      assert.deepEqual(
        [after.stories.some((s) => s.id === x || s.id === y), after.stories.some((s) => s.id === story), after.current],
        [false, true, story],
      )
    }
    assert.equal(
      (
        (await (
          await fetch(`${base}/stories/${first}`, { method: "PUT", body: JSON.stringify({ open: true }) })
        ).json()) as {
          current: number
        }
      ).current,
      first,
    ) // body-less still opens
    await fetch(`${base}/stories/${story}`, { method: "DELETE" })
    story = first
    await persona("nun")
    assert.deepEqual(await (await persona("monk")).json(), []) // the pick goes with it (test/library.test.ts)

    // A hat is a library row a role wears by id: put and worn by the Narrator,
    // its narrate tail ends the next request; deleted, gone again. A bad body is a 400.
    const hat = (v?: unknown) =>
      fetch(`${base}/hats/h`, {
        method: v === undefined ? "DELETE" : "PUT",
        body: v === undefined ? undefined : JSON.stringify(v),
      })
    const h = { name: "续写", narrate: { tail: [{ role: "user", text: "HAT-TAIL" }] } }
    assert.equal((await headOf("bare")).includes("HAT-TAIL"), false)
    assert.deepEqual(await (await hat(h)).json(), [{ id: "h", ...h }])
    assert.equal((await hat({ name: "x", narrate: { tail: [{ role: "tool", text: "" }] } })).status, 400)
    assert.deepEqual(await (await fetch(`${base}/hats`)).json(), [{ id: "h", ...h }])
    const dressed = { method: "PUT", body: JSON.stringify({ delta: { works: { narrate: { hat: "h" } } } }) }
    assert.equal((await fetch(`${base}/agents/builtin:narrator`, dressed)).status, 200)
    assert.ok((await headOf("worn")).includes("HAT-TAIL"))
    assert.deepEqual(await (await hat()).json(), [])
    assert.equal((await headOf("gone")).includes("HAT-TAIL"), false)
    assert.deepEqual(lib.agents.get("builtin:narrator").delta, {})

    // A pack is a library row a story names: put and picked, its fragment is in the next head; a bad body is a 400;
    // deleted, gone from the list, the story and the head. `when` and `role` do not get through the boundary.
    const pack = (v?: unknown, id = "kit") =>
      fetch(`${base}/packs/${id}`, {
        method: v === undefined ? "DELETE" : "PUT",
        body: v === undefined ? undefined : JSON.stringify(v),
      })
    const kit = { name: "文风", entries: [{ activation: "always" as const, id: "style", text: "PACK-STYLE" }] }
    const others = (rows: { id: string }[]) => rows.filter((r) => r.id !== "starter")
    const packsIn = async (r: Response) => others((await r.json()) as { id: string }[])
    assert.deepEqual(
      await packsIn(await pack({ ...kit, entries: [{ ...kit.entries[0], role: "user", unlock: { all: [] } }] })),
      [{ id: "kit", ...kit }],
    )
    assert.equal((await pack({ name: 1 })).status, 400)
    assert.equal((await pack({ name: "x", entries: [{ id: "a", layers: [] }] })).status, 400)
    assert.equal((await pack({ name: "x" }, "local")).status, 400)
    const layerRows = (await (await fetch(`${base}/packs`)).json()) as { id: string; default?: boolean }[]
    assert.deepEqual(
      layerRows.map((r) => [r.id, r.default]),
      [
        ["starter", true],
        ["kit", undefined],
      ],
    ) // the install's default marked
    await local({ persona: "monk" })
    await fetch(`${base}/stories/${story}`, { method: "PATCH", body: JSON.stringify({ pack: "kit" }) })
    assert.ok((await headOf("packed")).includes("PACK-STYLE"))
    assert.deepEqual(await packsIn(await pack()), [])
    assert.equal((await headOf("unpacked")).includes("PACK-STYLE"), false)
    // the mark: `default` on a PUT moves it, a DELETE takes it along; the ranks' names, those before too, are no one's id
    const marked = async (r: Response) =>
      ((await r.json()) as { id: string; default?: boolean }[]).flatMap((p) => (p.default ? [p.id] : []))
    assert.deepEqual(await marked(await pack({ ...kit, default: true })), ["kit"])
    assert.deepEqual(await marked(await pack()), [])
    assert.deepEqual(await marked(await pack({ ...player.pack, default: true }, "starter")), ["starter"])
    // 代称: story choices keep the player's table (local/names route is gone), a bad value is refused at the boundary
    assert.equal((await setting("names", { names: { char: "依瑞丝" } })).status, 404)
    assert.equal(
      (
        await fetch(`${base}/stories/${story}`, {
          method: "PATCH",
          body: JSON.stringify({ names: { char: "两\n行" } }),
        })
      ).status,
      400,
    )
    assert.equal(
      (
        await fetch(`${base}/stories/${story}`, {
          method: "PATCH",
          body: JSON.stringify({ names: { char: "依瑞丝" } }),
        })
      ).status,
      200,
    )
    const view = (await (await fetch(`${base}/card`)).json()) as {
      choices: { names: unknown }
      layer: { names: unknown; holes: unknown }
    }
    assert.deepEqual(view.choices.names, { char: "依瑞丝" })
    assert.deepEqual(view.layer.names, { char: "依瑞丝" })
    assert.deepEqual(view.layer.holes, [])
    await fetch(`${base}/stories/${story}`, { method: "PATCH", body: JSON.stringify({ names: {} }) })
  }))

// Many cards, one process (#116). The library binds no card: an empty one lists nothing and names no story; a card's
// page is served before any story of it; a story is made of a named card (an unknown one is a 400) and its routes
// answer that card. Stories run side by side, on one card and across two, each to its own node.
test("Many cards, one process (#116)", async () => {
  const data = open(":memory:")
  const two = { ...chat, id: CardId.make("two"), title: "二", greetings: [{ text: "G2" }] }
  const slowly = fake((o) => {
    const doc = readStage(o)
    return doc.phase === "narrate" ? { text: "hello world ".repeat(5), delay: 20 } : defaultAnswer(doc, canned)
  })
  const { handler } = tavern({ data: stocked(data, chat, two), model: () => slowly })
  const server = createServer(node(handler)).listen(0)
  const base = `http://localhost:${(server.address() as AddressInfo).port}`
  const on = (id: number, init: RequestInit = {}) => ({ ...init, headers: { "x-tavern-story": String(id) } })
  try {
    assert.deepEqual(await (await fetch(`${base}/stories`)).json(), { current: null, stories: [] })
    const line = { summary: chat.summary, origin: { via: "file" } } // a card's summary, facets and origin ride on its row
    assert.deepEqual(await (await fetch(`${base}/cards`)).json(), [
      { id: "two", title: "二", ...line, facets: facets(two) },
      { id: chat.id, title: chat.title, ...line, facets: facets(chat) },
    ])
    const page = (await (await fetch(`${base}/cards/two`)).json()) as { id: string; greetings: unknown[] }
    assert.deepEqual([page.id, page.greetings], ["two", [{ text: "G2" }]])
    assert.equal((await fetch(`${base}/cards/none`)).status, 404)
    const make = async (card: string) => {
      const r = await fetch(`${base}/stories`, { method: "POST", body: JSON.stringify({ card }) })
      return ((await r.json()) as { current: number }).current
    }
    assert.equal(
      (await fetch(`${base}/stories`, { method: "POST", body: JSON.stringify({ card: "none" }) })).status,
      400,
    )
    const [a, b, c] = [await make(chat.id), await make(chat.id), await make("two")]
    assert.equal(((await (await fetch(`${base}/card`, on(c))).json()) as { id: string }).id, "two")
    const listed = (await (await fetch(`${base}/stories`)).json()) as { current: number; stories: { card: string }[] }
    assert.deepEqual([listed.current, listed.stories.map((s) => s.card)], [c, ["two", chat.id, chat.id]])
    const act = (id: number) =>
      fetch(
        base,
        on(id, { method: "POST", body: JSON.stringify({ kind: "advance", input: { text: `on ${id}` } }) }),
      ).then(async (r) => {
        const list = sse(await r.text())
        assert.equal(list.at(-1)?.event, "synced")
        return list.findLast((e) => e.event === "change")!
      })
    const ends = await Promise.all([a, b, c].map(act))
    assert.deepEqual(
      ends.map((e) => [e.event, (e.data as Extract<Event, { kind: "change" }>).node?.input.text]),
      [a, b, c].map((id) => ["change", `on ${id}`]),
    )
  } finally {
    server.close()
  }
})

// Settings on the wire (what the library does with them is test/library.test.ts's): a secret goes in once and no answer but
// the reveal ever carries its value; a bad body is a 400, a provider's configuration on a probe too; a provider the
// library does not have is a 404 on its sub-routes; every listing failing is a 502.
test("Settings on the wire (what the library does with them is test/library.test.ts's)", async () => {
  const VALUE = "sk-test-0123456789abcdef"
  const dead = createServer().listen(0)
  const deadUrl = `http://localhost:${(dead.address() as AddressInfo).port}`
  dead.close()
  // the wire called directly, no listener: the same answers a socket carries
  const wire = tavern({ data: stocked(open(":memory:"), chat), model }).handler
  const fetch = (url: string, init?: RequestInit) => wire(new Request(url, init))
  const base = "http://tavern"
  const call = async (method: string, path: string, v?: unknown) => {
    const r = await fetch(base + path, { method, body: v === undefined ? undefined : JSON.stringify(v) })
    const text = await r.text()
    assert.ok(!text.includes(VALUE), `${method} ${path} leaked the key`)
    return { status: r.status, body: text ? JSON.parse(text) : undefined }
  }
  try {
    const made = (await call("POST", "/secrets", { name: "Relay key", type: "api_key", value: VALUE })).body
    assert.deepEqual(made, { id: made.id, name: "Relay key", type: "api_key", hint: "sk-tes****cdef" })
    assert.equal((await call("POST", "/secrets", { name: "x", type: "password", value: "v" })).status, 400)
    assert.equal((await call("PUT", `/secrets/${made.id}`, { name: "x", type: "api_key", value: 1 })).status, 400)
    const relay = {
      name: "Relay",
      enabled: true,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: deadUrl } },
      secret: made.id,
      models: [{ id: "m" }],
    }
    assert.deepEqual((await call("PUT", "/providers/relay", relay)).body, [{ id: "relay", ...relay }])
    assert.equal((await call("PUT", "/providers/bad", { ...relay, key: VALUE, enabled: "yes" })).status, 400)
    assert.equal((await call("GET", "/providers/relay/models")).status, 502)
    assert.equal((await call("POST", "/providers/relay/test", { model: 1 })).status, 400)
    assert.equal((await call("POST", "/providers/none/test")).status, 404)
    await call("PUT", "/providers/relay", { ...relay, secret: undefined })
    assert.equal((await call("POST", "/providers/relay/test")).status, 400) // the configuration's fault, not a finding
    const pair = { provider: "relay", model: "m" }
    const role = "/agents/builtin:narrator"
    const works = { narrate: { model: pair } }
    const saved = await call("PUT", role, { delta: { works } })
    assert.equal(saved.status, 200)
    assert.deepEqual((await call("GET", "/agents")).body, saved.body.agents)
    assert.deepEqual(
      saved.body.receipts.map((r: { targetId: string; summary: string }) => [r.targetId, r.summary]),
      [["builtin:narrator", "Narrator: narrate model"]],
    )
    assert.deepEqual((await call("PUT", role, { delta: { works } })).body.receipts, [], "as it already was")
    const narrator = (await call("GET", role)).body
    assert.equal(narrator.definition.id, "builtin:narrator")
    assert.deepEqual(narrator.delta, { works })
    assert.deepEqual(
      saved.body.agents.find((a: { definition: { id: string } }) => a.definition.id === "builtin:narrator"),
      narrator,
    )
    assert.deepEqual((await call("GET", "/agents/builtin:worldkeeper")).body.delta, {})
    assert.equal((await call("GET", "/agents/builtin:unknown")).status, 400)
    assert.equal((await call("GET", role + "/instructions?work=narrate")).status, 200)
    assert.equal((await call("GET", role + "/instructions?work=missing")).status, 400)
    for (const invalid of [
      { model: pair },
      { delta: { model: pair } },
      { delta: { works: { narrate: { model: "relay" } } } },
      { delta: { works: { narrate: { hat: null } } } },
      { delta: { packs: { narrate: "agent" } } },
    ])
      assert.equal((await call("PUT", role, invalid)).status, 400, JSON.stringify(invalid))
    const initial = windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS })
    assert.deepEqual((await call("GET", "/budget")).body, initial)
    const budget = { ceiling: 12_000 }
    assert.deepEqual((await call("PUT", "/budget", { budget })).body, windowBudget({ install: budget }))
    assert.deepEqual((await call("GET", "/budget")).body, windowBudget({ install: budget }))
    assert.equal((await call("PUT", "/budget", { budget: { ceiling: 0 } })).status, 400)
    assert.deepEqual((await call("PUT", "/budget", {})).body, initial)
    assert.deepEqual((await call("GET", role)).body, narrator)
    // decision providers: multi-provider CRUD, active selection, and per-model probing (including exact URLs)
    assert.deepEqual((await call("GET", "/decision")).body, { providers: [], active: null })
    assert.equal((await call("POST", "/decision/providers/none/test", { model: "x" })).status, 404)
    assert.equal(
      (
        await call("PUT", "/decision/providers/bad", {
          name: "Bad",
          enabled: true,
          format: "cohere",
          models: ["x"],
        })
      ).status,
      400,
    )
    const dec = {
      name: "Google Decisions",
      enabled: false,
      format: "google",
      models: ["gemini-decision-1"],
      url: "http://127.0.0.1:1/v1beta",
    }
    assert.deepEqual((await call("PUT", "/decision/providers/dec-g", dec)).body, {
      providers: [{ id: "dec-g", ...dec }],
      active: null,
    })
    assert.equal((await call("POST", "/decision/providers/dec-g/test", { model: "gemini-decision-1" })).status, 400) // no key
    assert.deepEqual((await call("PUT", "/decision/providers/dec-g", { ...dec, secret: made.id })).body, {
      providers: [{ id: "dec-g", ...dec, secret: made.id }],
      active: null,
    })
    const probe = (await call("POST", "/decision/providers/dec-g/test", { model: "gemini-decision-1" })).body
    assert.equal(probe.url, "http://127.0.0.1:1/v1beta/decisions")
    assert.equal(probe.status, 0) // nothing answered: a finding, not a 400
    assert.equal(probe.ok, false)
    assert.equal((await call("PUT", "/decision/active", { provider: "dec-g", model: "gemini-decision-1" })).status, 400) // disabled provider cannot be activated
    assert.deepEqual(
      (await call("PUT", "/decision/providers/dec-g", { ...dec, enabled: true, secret: made.id })).body,
      {
        providers: [{ id: "dec-g", ...dec, enabled: true, secret: made.id }],
        active: null,
      },
    )
    assert.deepEqual(
      (await call("PUT", "/decision/active", { provider: "dec-g", model: "gemini-decision-1" })).body.active,
      { provider: "dec-g", model: "gemini-decision-1" },
    )
    assert.equal((await call("PUT", "/decision/active", { provider: "dec-g", model: "missing" })).status, 400)
    // disabling preserves active; clearing with null works even while disabled
    assert.deepEqual(
      (await call("PUT", "/decision/providers/dec-g", { ...dec, enabled: false, secret: made.id })).body.active,
      { provider: "dec-g", model: "gemini-decision-1" },
    )
    assert.deepEqual((await call("PUT", "/decision/active", null)).body.active, null)
    await call("PUT", "/decision/providers/dec-g", { ...dec, enabled: true, secret: made.id })
    await call("PUT", "/decision/active", { provider: "dec-g", model: "gemini-decision-1" })
    // exact URL skips appending protocol path
    await call("PUT", "/decision/providers/dec-cf", {
      name: "Cloudflare Clef",
      enabled: true,
      format: "systemone",
      url: "http://127.0.0.1:1/ai/run/@cf/cloudflare/clef",
      exact: true,
      secret: made.id,
      models: ["@cf/cloudflare/clef"],
    })
    const exactProbe = (await call("POST", "/decision/providers/dec-cf/test", { model: "@cf/cloudflare/clef" })).body
    assert.equal(exactProbe.url, "http://127.0.0.1:1/ai/run/@cf/cloudflare/clef")
    assert.deepEqual((await call("DELETE", "/decision/providers/dec-g")).body.active, null)
    await call("DELETE", "/decision/providers/dec-cf")
    assert.deepEqual((await call("GET", "/decision")).body, { providers: [], active: null })
    // the model-name table: the vendored baseline while the library has no fetched row
    assert.equal(
      ((await call("GET", "/models/names")).body as NameTable).names["meta/muse-spark-1.1"]?.name,
      "Muse Spark 1.1",
    )
    assert.deepEqual((await call("DELETE", "/providers/relay")).body, [])
    // the reveal: the one route that answers the value, and only for a secret that exists
    assert.deepEqual(await (await fetch(`${base}/secrets/${made.id}/value`)).json(), { value: VALUE })
    assert.equal((await call("GET", "/secrets/none/value")).status, 404)
    assert.deepEqual((await call("DELETE", `/secrets/${made.id}`)).body, [])
  } finally {
    dead.close()
  }
})

// A body over its route's limit (1 MB; a card route has the card ceiling, 32 MB) is heard out and answered 413 with a
// code the client words. One that keeps coming far past the limit is cut off: its socket closes, and the handler must
// finish without writing headers to that closed response. On a card route a card past 1 MB goes in, a body of exactly
// the ceiling is read whole and judged by the gate, and one byte more is a 413 with nothing installed, through the node
// bridge and called directly alike. The ceiling's bodies are streamed, one 1 MB buffer sent again and again, so this
// process never holds 32 MB (#254).
test("A body over its route's limit (1 MB; a card route has the card ceiling", async () => {
  const big = (id: string, bytes: number) => {
    const card = { ...chat, id, fiction: [{ id: "f", text: "" }] }
    const text = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(card)))
    return JSON.stringify({ ...card, fiction: [{ id: "f", text }] })
  }
  const X = new Uint8Array(1 << 20).fill(0x78) // "x"
  /** Exactly `bytes` bytes: an opening that is no card (`[` and a line break), then x's. */
  const ceiling = function* (bytes: number) {
    yield new TextEncoder().encode("[\n")
    for (let left = bytes - 2; left > 0; left -= X.length) yield left < X.length ? X.subarray(0, left) : X
  }
  const stream = (chunks: Iterable<Uint8Array>) => {
    const it = chunks[Symbol.iterator]()
    return new ReadableStream<Uint8Array>({
      pull: (c) => {
        const next = it.next()
        if (next.done) c.close()
        else c.enqueue(next.value)
      },
    })
  }
  const shelved = () => lib.cards.list().map((row) => row.id)
  let writes = 0
  let done = Promise.withResolvers<void>()
  const api = node(app(handle(lib), { bind: "127.0.0.1", hosts: [], lang: "en" }))
  const server = createServer((req, res) => {
    const write = res.writeHead.bind(res)
    res.writeHead = ((...args: Parameters<typeof write>) => {
      writes++
      return write(...args)
    }) as typeof res.writeHead
    void api(req, res).then(done.resolve, done.reject)
  }).listen(0, "127.0.0.1")
  await new Promise<void>((resolve) => server.once("listening", resolve))
  const send = (body: string | Iterable<Uint8Array>, path = "/api/stories") =>
    new Promise<{ status?: number; body?: string; code?: string }>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, method: "POST" },
        (res) => {
          let text = ""
          res.setEncoding("utf8")
          res.on("data", (c: string) => (text += c))
          res.on("end", () => resolve({ status: res.statusCode, body: text }))
        },
      )
      req.on("error", (e: NodeJS.ErrnoException) => resolve({ code: e.code }))
      if (typeof body === "string") return void req.end(body)
      const it = body[Symbol.iterator]()
      const pump = () => {
        for (let next = it.next(); !next.done; next = it.next())
          if (!req.write(next.value)) return void req.once("drain", pump)
        req.end()
      }
      pump()
    })
  const story = (bytes: number) => JSON.stringify({ card: "x".repeat(bytes) })
  try {
    const over = await send(story((1 << 20) + 1))
    await done.promise
    assert.deepEqual(
      [over.status, JSON.parse(over.body!), writes],
      [413, { message: "body over 1 MB", code: "too-large", limit: 1 << 20 }, 1],
    )
    done = Promise.withResolvers<void>()
    const flood = await send(story(10 << 20))
    await done.promise
    // the client learns of the cut on its next read (ECONNRESET) or its next write (EPIPE), whichever the race gives
    assert.ok(flood.code === "ECONNRESET" || flood.code === "EPIPE", `flood ended with ${flood.code}`)
    assert.equal(writes, 1)
    // the card ceiling: a card past the ordinary 1 MB goes in; a body of exactly 32 MB is read and refused by the gate,
    // not by its size; one byte more is heard out and refused in words, and neither leaves anything on the shelf
    done = Promise.withResolvers<void>()
    const whole = await send(big("big", (1 << 20) + (64 << 10)), "/api/cards?replace=1")
    await done.promise
    assert.deepEqual([whole.status, (JSON.parse(whole.body!) as { card: { id: string } }).card.id], [200, "big"])
    assert.ok(lib.cards.get(CardId.make("big")).fiction[0].text!.length > 1 << 20)
    const shelf = shelved()
    done = Promise.withResolvers<void>()
    const full = await send(ceiling(CARD_BYTES), "/api/cards?replace=1")
    await done.promise
    assert.deepEqual([full.status, (JSON.parse(full.body!) as { code: string }).code], [400, "card-invalid"])
    done = Promise.withResolvers<void>()
    const past = await send(ceiling(CARD_BYTES + 1), "/api/cards?replace=1")
    await done.promise
    // the card route takes a bundle's ceiling (512 MB) at the wire; a text past the card ceiling is the shelf's 413
    assert.deepEqual([past.status, (JSON.parse(past.body!) as { code: string }).code], [413, "too-large"])
    assert.deepEqual(shelved(), shelf)
    // called directly: the same answers
    const direct = handle(lib)
    const post = (path: string, body: string | Iterable<Uint8Array>) =>
      direct(
        new Request(`http://tavern${path}`, {
          method: "POST",
          ...(typeof body === "string" ? { body } : { body: stream(body), duplex: "half" }),
        }),
      )
    const refused = await post("/stories", story((1 << 20) + 1))
    assert.deepEqual(
      [refused.status, await refused.json()],
      [413, { message: "body over 1 MB", code: "too-large", limit: 1 << 20 }],
    )
    const flooded = await post("/stories", story(10 << 20))
    assert.equal(flooded.status, 413)
    assert.equal((await post("/cards?replace=1", big("big", (1 << 20) + (64 << 10)))).status, 200)
    const read = await post("/cards?replace=1", ceiling(CARD_BYTES))
    assert.deepEqual([read.status, ((await read.json()) as { code: string }).code], [400, "card-invalid"])
    const tooBig = await post("/cards?replace=1", ceiling(CARD_BYTES + 1))
    assert.deepEqual(
      [tooBig.status, await tooBig.json()],
      [413, { message: "card text over 32 MB", code: "too-large", limit: CARD_BYTES }],
    )
    assert.deepEqual(shelved(), shelf)
    assert.deepEqual(await (await direct(new Request("http://tavern/host"))).json(), {
      version: "dev",
      scripted: false,
      page: false,
      pid: process.pid,
    })
    // /locals with several cards on the shelf: one row a card, a card without a row on its default, and a card
    // removed gone from the answer with it
    const rowsOf = async () => (await (await direct(new Request("http://tavern/locals"))).json()) as object
    lib.locals.write(CardId.make("big"), { tags: ["kept"] })
    assert.deepEqual(await rowsOf(), {
      big: { id: "local", name: "big", card: "big", tags: ["kept"] },
      [chat.id]: lib.locals.read(chat.id),
    })
    lib.cards.remove(CardId.make("big"))
    assert.deepEqual(Object.keys(await rowsOf()), [chat.id])
  } finally {
    server.close()
  }
})

// The app on one port: /api is the session with the prefix stripped; a path with an extension is a file of the build
// (hashed assets cached for good) or a 404; any other path is the client's index.html.
test("The app on one port: /api is the session with the prefix stripped", async () => {
  const dist = await mkdtemp(join(tmpdir(), "tavern-dist-"))
  await mkdir(join(dist, "assets"))
  await writeFile(join(dist, "index.html"), "<!doctype html><title>t</title>")
  await writeFile(join(dist, "assets", "a.js"), "export {}")
  const server = listen(app(handle(lib), { dist, bind: "127.0.0.1", hosts: [], lang: "en" }), "127.0.0.1", 0)
  const base = `http://127.0.0.1:${server.port}`
  try {
    const got = async (path: string) => {
      const r = await fetch(base + path)
      return [r.status, r.headers.get("content-type"), r.headers.get("cache-control"), await r.text()] as const
    }
    const index = [200, "text/html; charset=utf-8", "no-cache", "<!doctype html><title>t</title>"]
    for (const path of [
      "/%",
      "/assets/%00.js",
      "/%E0%A4%A",
      "/api/cards/%",
      "/api/personas/%",
      "/api/providers/%/models",
    ])
      assert.equal((await got(path))[0], 400)
    assert.deepEqual(await got("/"), index)
    assert.deepEqual(await got("/stories"), index) // the client's route, not the session's
    assert.deepEqual(await got("/assets/a.js"), [
      200,
      "text/javascript",
      "public, max-age=31536000, immutable",
      "export {}",
    ])
    assert.equal((await got("/assets/b.js"))[0], 404)
    assert.deepEqual((await got("/..%2Fassets%2Fa.js")).slice(0, 2), [200, "text/html; charset=utf-8"]) // never above the build
    assert.equal(((await (await fetch(`${base}/api/cards/${chat.id}`)).json()) as { id: string }).id, chat.id)
    assert.ok(Array.isArray(((await (await fetch(`${base}/api/stories`)).json()) as { stories: unknown[] }).stories))
    assert.equal((await fetch(`${base}/api`)).status, 404) // the session's "/" takes POST only
    // Custom-scheme URLs have `origin === "null"` under WHATWG URL: `app()` still strips `/api` cleanly.
    const custom = app(handle(lib), { bind: "127.0.0.1", hosts: [], lang: "en" })
    assert.equal(
      ((await (await custom(new Request(`mygo://localhost/api/cards/${chat.id}`))).json()) as { id: string }).id,
      chat.id,
    )
    assert.deepEqual(await (await custom(new Request("mygo://localhost/api/stories/search?q=nowhere"))).json(), [])
    assert.equal((await custom(new Request("mygo://localhost/api"))).status, 404)
  } finally {
    await server.stop(true)
    await rm(dist, { recursive: true })
  }
})

// A tavern with no assigned or environment model still answers GET /nodes (the fold reads no model); the first line
// it is sent fails with the code the client links to Settings → Agent by (issue #61); a pair on a disabled provider
// with the code it links to Settings → 服务商 by (#189).
test("A tavern with no assigned or environment model still answers GET /nodes (the fold reads no model)", async () => {
  const t = tavern({ data: stocked(open(":memory:"), chat) })
  const headers = { "x-tavern-story": String(t.lib.stories.create(chat.id)) }
  const bare = createServer(node(t.handler)).listen(0)
  const base = `http://localhost:${(bare.address() as AddressInfo).port}`
  try {
    assert.equal((await fetch(`${base}/nodes`, { headers })).status, 200)
    const none = sse(
      await (
        await fetch(base, { method: "POST", headers, body: JSON.stringify({ kind: "advance", input: { text: "hi" } }) })
      ).text(),
    ).at(-1)!
    assert.deepEqual([none.event, none.data.code], ["error", "no-model"])
    t.lib.providers.put({
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: false,
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: "http://localhost:1" } },
      secret: SecretId.make("k"),
      models: [{ id: ModelId.make("m") }],
    })
    t.lib.agents.set("builtin:narrator", {
      works: { narrate: { model: { provider: ProviderId.make("relay"), model: ModelId.make("m") } } },
    })
    const off = sse(
      await (
        await fetch(base, { method: "POST", headers, body: JSON.stringify({ kind: "advance", input: { text: "hi" } }) })
      ).text(),
    ).at(-1)!
    assert.deepEqual([off.event, off.data.code], ["error", "provider-disabled"])
    // An unfamiliar gateway error reaches the browser whole.
    const body = JSON.stringify({
      error: { code: "group_model_denied", message: "Forbidden", detail: "x".repeat(8000) },
    })
    const refusing = createServer((_, res) => {
      res.writeHead(403, { "content-type": "application/json", "request-id": "req_1" })
      res.end(body)
    }).listen(0)
    await once(refusing, "listening")
    const port = (refusing.address() as AddressInfo).port
    const key = t.lib.secrets.add({ name: "K", value: "sk-test-0123456789abcdef" })
    t.lib.providers.put({
      id: ProviderId.make("relay"),
      name: "Relay",
      enabled: true,
      defaultFormat: "anthropic",
      endpoints: { anthropic: { url: `http://localhost:${port}` } },
      secret: key.id,
      models: [{ id: ModelId.make("m") }],
    })
    try {
      const refused = sse(
        await (
          await fetch(base, {
            method: "POST",
            headers,
            body: JSON.stringify({ kind: "advance", input: { text: "hi" } }),
          })
        ).text(),
      ).at(-1)!
      const wire = refused.data as Record<string, unknown>
      assert.deepEqual(
        [wire.kind, wire.code, wire.status, wire.body, wire.requestId],
        ["error", "upstream", 403, body, "req_1"],
      )
    } finally {
      refusing.close()
    }
  } finally {
    bare.close()
  }
})

// End to end, one failure on three surfaces: record's provider answers 401 (the prose comes from the scripted model,
// so a node lands). The running server's logbook draws the block on its screen, the failed call is stored under the
// node with its fault (the Inspector's trace, no body), and the wire's `error` event carries the same code.
test("End to end, one failure on three surfaces: record's provider answers 401", async () => {
  const refusing = createServer((_, res) => {
    res.writeHead(401, { "content-type": "application/json", "request-id": "req_2" })
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }))
  }).listen(0)
  await once(refusing, "listening")
  const port = (refusing.address() as AddressInfo).port
  const screen = memoryScreen({ columns: 48 })
  const logbook = openLogbook({ screen })
  const t = tavern({ data: stocked(open(":memory:"), chat), model, logbook })
  logbook.host({ url: "http://127.0.0.1:7777", data: "/srv/tavern", version: "dev", model: "Relay / m" })
  const key = t.lib.secrets.add({ name: "K", value: "sk-test-0123456789abcdef" })
  t.lib.providers.put({
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: `http://localhost:${port}` } },
    secret: key.id,
    models: [{ id: ModelId.make("m") }],
  })
  t.lib.agents.set("builtin:worldkeeper", {
    works: { record: { model: { provider: ProviderId.make("relay"), model: ModelId.make("m") } } },
  })
  const story = t.lib.stories.create(chat.id)
  const bare = createServer(node(t.handler)).listen(0)
  const base = `http://localhost:${(bare.address() as AddressInfo).port}`
  try {
    const events = sse(
      await (
        await fetch(base, {
          method: "POST",
          headers: { "x-tavern-story": String(story) },
          body: JSON.stringify({ kind: "advance", input: { text: "hi" } }),
        })
      ).text(),
    )
    // a failed record is the node's outcome, not the turn's failure: the stream ends without an error event
    assert.ok(events.every((e) => e.event !== "error"))
    const node = t.lib.session(story).log.head!
    assert.equal(t.lib.session(story).log.nodes.get(node)!.stages?.record?.status, "failed")
    const stored = t.lib.trace(story, node) as { phase: string; model?: string; fault?: Record<string, unknown> }[]
    const failed = stored.find((c) => c.fault)!
    assert.equal(failed.phase, "record")
    assert.equal(failed.model, "m")
    assert.equal(failed.fault!["code"], "upstream")
    assert.equal(failed.fault!["status"], 401)
    assert.match(String(failed.fault!["body"]), /invalid x-api-key/) // the upstream's own words, in the trace too
    const shown = screen.shown().join("\n")
    assert.match(shown, /HTTP 401/)
    assert.match(shown, /invalid x-api-key/)
  } finally {
    bare.close()
    refusing.close()
  }
})

test("text bodies are gzipped when accepted; the turn stream is not", async () => {
  // listen gzips a text body for a client that takes it; the turn stream and a client that does not stay raw
  const body = JSON.stringify({ prose: "她".repeat(4000) })
  const server = listen(
    async (r) => {
      const path = new URL(r.url).pathname
      if (path === "/sse") return new Response("data: 1\n\n", { headers: { "content-type": "text/event-stream" } })
      if (path === "/204" || path === "/304") return new Response(null, { status: Number(path.slice(1)) })
      return new Response(path === "/tiny" ? "[]" : body, {
        headers: { "content-type": path === "/export.yaml" ? "application/yaml" : "application/json", vary: "Origin" },
      })
    },
    "127.0.0.1",
    0,
  )
  try {
    const at = `http://127.0.0.1:${server.port}`
    const gz = { "accept-encoding": "gzip" }
    const zipped = await fetch(at, { headers: gz, decompress: false })
    assert.equal(zipped.headers.get("content-encoding"), "gzip")
    const bytes = new Uint8Array(await zipped.arrayBuffer())
    assert.ok(bytes.length < body.length / 10)
    assert.equal(new TextDecoder().decode(Bun.gunzipSync(bytes)), body)
    for (const encoding of ["identity", "*;q=1, gzip;q=0", "x-gzip"]) {
      const plain = await fetch(at, { headers: { "accept-encoding": encoding }, decompress: false })
      assert.equal(plain.headers.get("content-encoding"), null)
      assert.match(plain.headers.get("vary")!, /origin, accept-encoding/i)
      assert.equal(await plain.text(), body)
    }
    const head = await fetch(at, { method: "HEAD", headers: gz })
    assert.match(head.headers.get("vary")!, /accept-encoding/i)
    assert.equal(await head.text(), "")
    const small = await fetch(at + "/tiny", { headers: gz, decompress: false })
    assert.equal(small.headers.get("content-encoding"), null)
    assert.equal(await small.text(), "[]")
    for (const status of [204, 304]) {
      const empty = await fetch(at + "/" + status, { headers: gz })
      assert.equal(empty.status, status)
      assert.equal(empty.headers.get("content-encoding"), null)
    }
    const yaml = await fetch(at + "/export.yaml", { headers: { "accept-encoding": "GZip;q=0.5" } })
    assert.equal(yaml.headers.get("content-encoding"), "gzip")
    assert.equal(await yaml.text(), body)
    const sse = await fetch(`${at}/sse`, { headers: gz, decompress: false })
    assert.equal(sse.headers.get("content-encoding"), null)
    assert.equal(await sse.text(), "data: 1\n\n")
  } finally {
    await server.stop(true)
  }
})

// Cancelling an attached `/turn` SSE response cleans up without error while the story turn finishes cleanly.
// Exact 15,000 ms keepalive timing is verified deterministically with TestClock in `timing.test.ts`.
test("Cancelling an attached `/turn` SSE response leaves the turn finishing cleanly", async () => {
  const data = stocked(open(":memory:"), { ...chat, greetings: [{ text: "G" }] })
  const slowLib = library({
    data,
    model: () =>
      fake((o) => {
        const doc = readStage(o)
        return doc.phase === "narrate" ? { text: "Silent thought then prose.", delay: 40 } : defaultAnswer(doc, canned)
      }),
  })
  const storyId = slowLib.stories.create(chat.id)
  await withServer(slowLib, async (base) => {
    const r = await fetch(base, {
      method: "POST",
      headers: { "x-tavern-story": String(storyId) },
      body: JSON.stringify({ kind: "advance", parent: null, input: { text: "wait for thoughts" } }),
    })
    assert.equal(r.status, 200)
    const attachRes = await fetch(`${base}/turn`, { headers: { "x-tavern-story": String(storyId) } })
    assert.equal(attachRes.status, 200)
    // a reverse proxy in front passes each frame on as it comes, keepalives too
    for (const res of [r, attachRes]) assert.equal(res.headers.get("x-accel-buffering"), "no")
    const attachReader = attachRes.body!.getReader()
    const first = await attachReader.read()
    assert.equal(first.done, false)
    assert.match(new TextDecoder().decode(first.value), /event: attach\n/)
    await attachReader.cancel()
    const restEvents: TurnStreamEvent[] = []
    const ended = await readTurnEvents(r.body!, (e) => restEvents.push(e))
    assert.equal(ended, true)
    assert.ok(restEvents.some((e) => e.kind === "change" && "node" in e && e.node !== undefined))
  })
})

test("Path params are decoded once, long IDs work past 100 chars, and sync read defects hit reportDefect", async () => {
  const longId = "card-" + "x".repeat(120)
  const data = stocked(open(":memory:"), { ...chat, id: CardId.make(longId), title: "Long Card" })
  const defects: string[] = []
  const lib = library({
    data,
    model: () => fake((o) => defaultAnswer(readStage(o), canned)),
  })
  lib.reportDefect = (msg) => defects.push(msg)
  const wire = handle(lib)

  // Personas allow literal `%20`, spaces, and `%`: path params must be decoded once, never twice.
  const putPersona = async (id: string, name: string) => {
    const res = await wire(
      new Request(`http://tavern/personas/${encodeURIComponent(id)}`, {
        method: "PUT",
        body: JSON.stringify({ name, text: "" }),
      }),
    )
    assert.equal(res.status, 200, id)
    return (await res.json()) as { id: string; name: string }[]
  }
  await putPersona("story%20draft", "Percent Literal")
  await putPersona("story draft", "Space Literal")
  const rows = await putPersona("100%", "Trailing Percent")
  assert.deepEqual(
    rows.map((r) => [r.id, r.name] as const).sort((a, b) => a[0].localeCompare(b[0])),
    [
      ["100%", "Trailing Percent"],
      ["story draft", "Space Literal"],
      ["story%20draft", "Percent Literal"],
    ],
  )
  const afterDel = await wire(
    new Request(`http://tavern/personas/${encodeURIComponent("story%20draft")}`, { method: "DELETE" }),
  )
  assert.equal(afterDel.status, 200)
  assert.deepEqual(((await afterDel.json()) as { id: string }[]).map((r) => r.id).sort(), ["100%", "story draft"])

  // Long CardId (> 100 chars) works on param routes.
  const wholeRes = await wire(new Request(`http://tavern/cards/${encodeURIComponent(longId)}/whole`))
  assert.equal(wholeRes.status, 200)
  assert.equal(((await wholeRes.json()) as { card: { title: string } }).card.title, "Long Card")

  // Sync storage exception on GET /cards must still flow through diagnose + reportDefect.
  lib.cards.list = () => {
    throw new Error("disk read exploded")
  }
  const failed = await wire(new Request("http://tavern/cards"))
  assert.equal(failed.status, 500)
  assert.deepEqual(await failed.json(), { code: "internal", message: "" })
  assert.equal(defects.length, 1)
})

test("the model names a browser is handed leave out what only an agent reads, read or refreshed", async () => {
  const data = open(":memory:")
  const one = {
    name: "One",
    tool_call: true,
    structured_output: true,
    reasoning_options: [{ type: "toggle" }],
    cost: { input: 1, output: 2 },
  }
  const lib = library({ data, fetch: async () => Response.json({ acme: { models: { one } } }) })
  const wire = handle(lib)
  try {
    const handed = { version: "", names: { "acme/one": { name: "One", family: "", tools: true } } }
    for (const method of ["POST", "GET"]) {
      const res = await wire(new Request("http://tavern/models/names", { method }))
      assert.deepEqual(await res.json(), handed, method)
    }
    // the catalog's own reader keeps them
    assert.deepEqual(lib.ports.modelNames?.()["acme/one"]?.cost, { input: 1, output: 2 })
  } finally {
    data.close()
  }
})

test("POST /storybook/parse returns 400 on bad YAML/schema without reporting defects and accepts bodies past 1 MiB", async () => {
  const data = open(":memory:")
  const defects: string[] = []
  const lib = library({ data })
  lib.reportDefect = (msg) => defects.push(msg)
  const wire = handle(lib)
  try {
    const badYaml = await wire(
      new Request("http://tavern/storybook/parse", { method: "POST", body: "knots:\n  - id: [unterminated" }),
    )
    assert.equal(badYaml.status, 400)
    assert.equal(((await badYaml.json()) as { code: string }).code, "rejected")

    const badSchema = await wire(
      new Request("http://tavern/storybook/parse", { method: "POST", body: "knots: not-an-array\n" }),
    )
    assert.equal(badSchema.status, 400)
    assert.equal(((await badSchema.json()) as { code: string }).code, "rejected")
    assert.equal(defects.length, 0)

    // > 1 MiB payload succeeds under the CARD_BYTES ceiling
    const bigBrief = "a".repeat((1 << 20) + 1024)
    const largeYaml = `knots:\n  - id: start\n    kind: start\n    title: Start\n    brief: "${bigBrief}"\n    diverts:\n      - to: end\n  - id: end\n    kind: end\n    title: End\n    brief: Done\n`
    const ok = await wire(new Request("http://tavern/storybook/parse", { method: "POST", body: largeYaml }))
    assert.equal(ok.status, 200)
    const parsed = (await ok.json()) as { storybook: { knots: { id: string; brief: string }[] } }
    assert.equal(parsed.storybook.knots.length, 2)
    assert.equal(parsed.storybook.knots[0].brief.length, bigBrief.length)
  } finally {
    data.close()
  }
})
