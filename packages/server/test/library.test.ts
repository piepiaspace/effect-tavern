import { laid } from "@effect-tavern/runtime/support/perform.ts"
import { test } from "vite-plus/test"
import {
  CardId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  PersonaId,
  ProductId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
// The library (src/library.ts) through its own interface, over an in-memory store: stories and their sessions on the
// cards their rows name, the turn in flight (runtime story-turn.ts), the persona cascade, the vault, model and hat bindings, the
// fold policy, model listings and probes against local fake upstreams, the card shelf. What the wire makes of it
// (status codes, SSE, headers) is test/serve.test.ts's.
import { LLMock } from "@copilotkit/aimock"
import { fake, fakeText, type Model } from "@effect-tavern/provider"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { APP_DEFAULT_RECENT_TOKENS, windowBudget } from "@effect-tavern/runtime/src/budget.ts"
import { makeSession, type Call, type Store } from "@effect-tavern/runtime/src/session.ts"
import { chat, recordingPlayer as player } from "../../runtime/test/cards/index.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Effect, Fiber, Stream } from "effect"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { open, type Data } from "../src/data.ts"
import { library } from "../src/library.ts"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { InvalidRequest, NoStory } from "../src/errors.ts"
import { shelf } from "../src/shelf.ts"
import { openLogbook } from "../src/logbook.ts"
import { makeTurn, type Out } from "@effect-tavern/runtime/src/story-turn.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"
import { languageWorks, type WorkDelta } from "@effect-tavern/runtime/src/agents/index.ts"

// the localhost upstreams below stay off a shell proxy: through one, a refused socket comes back as the proxy's 502
process.env.NO_PROXY = "localhost,127.0.0.1"
const env = fake(() => ({ text: "hello world" }))
const model = () => env
const at = (s: { address: () => unknown }) => `http://localhost:${(s.address() as AddressInfo).port}`
/** `data` with `cards` on its shelf: a test installs what it plays, the program comes with none. Its default pack is
 *  the recording one (notes on). */
const stocked = (data: Data, ...cards: Card[]) => {
  for (const c of cards) shelf(data).install(c, { via: "file" }, { replace: true })
  data.packs.put(player.pack!)
  return data
}
const canned = { notes: "N1", options: ["A", "B", "C", "D"], people: [], scene: { place: "P", present: [] } }

// A card-owned theater can be enabled on a single story without mutating the card or drifting its checkpoint.
test("A card-owned theater can be enabled per story with no pack and leaves the card clean", async () => {
  const card: Card = {
    ...chat,
    theaters: [{ id: ProductId.make("notes"), text: "Summarize.", on: false }],
  }
  const lib = library({
    data: stocked(open(":memory:"), card),
    model: () => fake((o) => defaultAnswer(readStage(o), canned)),
  })
  const story = lib.stories.create(card.id, { pack: null })
  assert.equal(lib.session(story).layer.theaters.find((p) => p.id === "notes")?.mode, "off")
  lib.stories.patch(story, { products: { "card:notes": "auto" } })
  assert.equal(lib.cards.get(card.id).theaters?.find((p) => p.id === "notes")?.on, false)
  assert.equal(lib.cards.list().find((c) => c.id === card.id)?.origin.edited, undefined)
  assert.equal(lib.checkpoints.get("card", card.id).standing.status, "clean")
  await Effect.runPromise(
    Stream.runDrain(lib.turn(story).start({ kind: "advance", parent: null, input: { text: "推开城门。" } })),
  )
  const log = lib.session(story).log
  assert.equal(log.nodes.get(log.head!)!.theaters.notes, "N1")
})

test("A library over `data` with chat and `other` on its shelf", async () => {
  const other: Card = { ...chat, id: CardId.make("other"), title: "别处" }
  const over = (data: Data, m: () => Model = model) => library({ data: stocked(data, chat, other), model: m })
  // The library holds no open story and binds no card: a session per story, on the card its row names, opened on first
  // use and kept. The player's rows are read per request, so a write reaches every open session. The listing is every card's, each row naming its card and
  // whether a turn is in flight; a card's own is a filter. A batch delete with a card takes that card's own among the
  // ids, their sessions with them.
  {
    const data = open(":memory:")
    const solo = over(data)
    const a = solo.stories.create(chat.id)
    const b = solo.stories.create(chat.id)
    assert.throws(() => solo.stories.create(CardId.make("nowhere")), /no card nowhere/)
    const sessions = [solo.session(a), solo.session(b)]
    solo.stories.patch(a, { names: { char: "写入" } })
    assert.deepEqual(
      sessions.map((s) => s.layer.names["char"]),
      ["写入", undefined],
    )
    solo.stories.del(b)
    assert.throws(() => solo.session(b), /no story/)
    assert.throws(() => solo.stories.del(b), /no story/)
    const theirs = solo.stories.create(other.id)
    assert.deepEqual(
      solo.stories.list().map((s) => [s.id, s.card, s.busy]),
      [
        [theirs, other.id, null],
        [a, chat.id, null],
      ],
    )
    assert.equal(solo.session(theirs).meta.id, other.id) // the story's card, not the first on the shelf
    assert.deepEqual(
      solo.stories.list(chat.id).map((s) => s.id),
      [a],
    )
    const [x, y] = [solo.stories.create(chat.id), solo.stories.create(chat.id)]
    solo.session(x)
    solo.stories.delMany([x, y, theirs, StoryId.make(999)], chat.id)
    assert.deepEqual(
      solo.stories.list(chat.id).map((s) => s.id),
      [a],
    )
    assert.throws(() => solo.session(x), /no story/) // its open session went with it
    assert.equal(data.stories.list("other")[0]?.id, theirs) // another card's id is left alone
  }
  // A blank workshop card calls narrate alone. Adding a lore entry brings lookup into its next turn.
  {
    const phases: string[] = []
    const scripted = fake((o) => {
      const doc = readStage(o)
      phases.push(doc.phase)
      return doc.phase === "narrate" ? { text: "雨停了。" } : defaultAnswer(doc, canned)
    })
    const lib = library({ data: open(":memory:"), model: () => scripted })
    lib.packs.del("starter") // its options would ask record of every turn
    const made = lib.cards.create()
    const story = lib.stories.create(made.id)
    const say = (text: string) =>
      Effect.runPromise(
        Stream.runDrain(
          lib.turn(story).start({ kind: "advance", parent: lib.session(story).log.head, input: { text } }),
        ),
      )
    await say("你好")
    assert.deepEqual([phases, lib.session(story).log.nodes.size], [["narrate"], 1])
    lib.cards.save(made.id, {
      ...lib.cards.get(made.id),
      lore: [{ id: "盐帮", layers: ["盐帮是城里最大的帮会。"], unlock: { all: [] }, offer: { any: [] } }],
    })
    phases.length = 0
    await say("盐帮是什么")
    assert.deepEqual([...new Set(phases)], ["lookup", "narrate"])
  }
  // A new story snapshots the install's default pack; one with none sends the player's line alone. A card's dynamic
  // opening uses its own selection at turn zero.
  {
    const messages: { role: string; text: string }[][] = []
    const data = open(":memory:")
    const lib = library({
      data,
      model: () =>
        fake((o) => {
          const doc = readStage(o)
          if (doc.phase === "narrate") messages.push(o.prompt.map((m) => ({ role: m.role, text: fakeText(m) })))
          return defaultAnswer(doc, canned)
        }),
    })
    const free = lib.cards.create().id
    assert.equal(lib.view(free).choices.pack, "starter")
    const first = lib.stories.create(free),
      bare = lib.stories.create(free)
    lib.stories.patch(bare, { pack: null })
    lib.packs.put({
      id: "other",
      name: "包乙",
      default: true,
      entries: [{ id: "voice", activation: "always", text: "包乙开场" }],
    })
    const third = lib.stories.create(free)
    assert.deepEqual(
      [first, bare, third].map((id) => data.stories.get(id)?.pack),
      ["starter", null, "other"],
    )
    const text = "帮我看这段代码"
    await Effect.runPromise(Stream.runDrain(lib.turn(bare).start({ kind: "advance", parent: null, input: { text } })))
    assert.deepEqual(messages, [[{ role: "user", text: `<input>\n${text}\n</input>` }]])
    const id = lib.cards.create().id
    lib.cards.save(id, { ...lib.cards.get(id), greetings: [{ note: "从城门说起。" }] })
    const opening = lib.stories.create(id)
    lib.stories.patch(opening, { pack: PackId.make("other") })
    await Effect.runPromise(Stream.runDrain(lib.turn(opening).start({ kind: "greet" })))
    assert.ok(messages.at(-1)?.some((m) => m.text.includes("包乙开场")))
    assert.ok(messages.at(-1)?.some((m) => m.text.includes("<player_note>") && m.text.includes("从城门说起。")))
    // a story's own pick is its alone: a new one takes the default
    const sibling = lib.stories.create(id)
    assert.equal(data.stories.get(sibling)?.pack, lib.view(id).choices.pack)
    assert.equal(data.stories.get(opening)?.pack, "other")

    data.close()
  }
  // Returning to an asset's authored default restores its clean checkpoint. The spelling of enabled is immaterial.
  {
    const lib = library({ data: open(":memory:") })
    const card = lib.cards.get(lib.cards.create().id)
    const entries = [
      { id: "implicit", text: "随时" },
      { id: "explicit", text: "总是", enabled: true },
    ]
    lib.cards.install({ ...card, lore: entries }, { via: "file" }, { replace: true })
    lib.packs.put({ id: "test", name: "", entries })
    assert.equal(lib.packs.fork("test", "Writing pack").name, "Writing pack")
    assert.throws(() => lib.packs.fork("test"), /needs a name/)
    for (const entry of entries) {
      const off = entries.map((e) => (e.id === entry.id ? { ...e, enabled: false } : e))
      const on = entries.map((e) => (e.id === entry.id ? { ...e, enabled: true } : e))
      lib.packs.put({ id: "test", name: "", entries: off })
      assert.equal(lib.checkpoints.get("pack", "test").standing.status, "drifted")
      lib.packs.put({ id: "test", name: "", entries: on })
      assert.equal(lib.checkpoints.get("pack", "test").standing.status, "clean")
      lib.cards.save(card.id, { ...card, lore: off })
      assert.equal(lib.checkpoints.get("card", card.id).standing.status, "drifted")
      lib.cards.save(card.id, { ...card, lore: on })
      assert.equal(lib.checkpoints.get("card", card.id).standing.status, "clean")
    }
  }
  // The turn in flight is the story's (runtime story-turn.ts), crossed in process as the wire crosses it. Three stories, two on one
  // card and one on another, each run a turn at once and each lands. A turn whose only listener goes away runs on to its
  // node; a late `attach` gets the phase and the draft so far, then the live events to the node. A second turn on a busy
  // story is refused. A stop before the first character withdraws (nothing saved, the story free at once), after it the
  // turn finishes a `stopped` node. A failure nobody heard waits for one attach, which consumes it. The persona in force
  // is each story's own card's pick.
  {
    const seen: string[] = [] // every narrate request, as text
    const slow = fake((o) => {
      const doc = readStage(o)
      if (doc.phase !== "narrate") return defaultAnswer(doc, canned)
      if (o.prompt.some((m) => fakeText(m).includes("lost"))) throw new Error("narrator unavailable") // nothing written
      seen.push(o.prompt.map(fakeText).join("\n"))
      return { text: "hello world ".repeat(10), delay: 10 }
    })
    const data = open(":memory:")
    const lib = over(data, () => slow)
    const run = (s: Stream.Stream<Out>) => Effect.runPromise(Stream.runCollect(s)).then((es) => [...es])
    const landed = (es: Out[]) => (es.at(-1) as Extract<Out, { kind: "change" }>).node!
    const act = (text: string) => ({ kind: "advance" as const, parent: null, input: { text } })
    const [p, q, r] = [lib.stories.create(chat.id), lib.stories.create(chat.id), lib.stories.create(other.id)]
    const all = await Promise.all([p, q, r].map((id) => run(lib.turn(id).start(act(`story ${id}`)))))
    assert.deepEqual(
      all.map((es) => landed(es).turn.input.text),
      [p, q, r].map((id) => `story ${id}`),
    )
    assert.deepEqual(
      [p, q, r].map((id) => lib.session(id).log.nodes.size),
      [1, 1, 1],
    )
    assert.ok(Object.keys(lib.calls(p).list()).length === 1) // filed by the turn under its node

    // the listener leaves mid-narrate; the turn goes on, an attach picks it up where it stands and runs to the node
    const t = lib.turn(p)
    const gone = Effect.runFork(Stream.runDrain(t.start(act("slow"))))
    while (!t.attach()?.draft?.text) await new Promise((f) => setTimeout(f, 5))
    await Effect.runPromise(Fiber.interrupt(gone))
    assert.equal(lib.stories.list().find((s) => s.id === p)!.busy, "narrate")
    assert.throws(() => t.start(act("again")), /in flight/)
    assert.throws(() => lib.stories.del(p), /busy/) // its writes would land on nothing
    lib.stories.delMany([p])
    assert.ok(lib.exists(p))
    const back = t.attach()!
    assert.deepEqual(
      [back.phase, back.draft!.parent, back.draft!.input, back.draft!.text.length > 0],
      ["narrate", null, { text: "slow" }, true],
    )
    const rest = await run(back.events)
    assert.equal(landed(rest).turn.input.text, "slow")
    assert.equal(landed(rest).turn.proseStatus, "generated")
    assert.deepEqual([t.busy, t.attach(), lib.session(p).log.nodes.size], [null, undefined, 2])

    // stop: the run's node is written before any call, so a stop at once lands it `stopped` with no prose, the stream
    // ending clean; a stop after the first characters lands them
    const early = run(t.start(act("never")))
    assert.equal(t.stop(), "halted")
    const none = landed(await early)
    assert.deepEqual([none.turn.input.text, none.turn.proseStatus, none.turn.reply], ["never", "stopped", []])
    assert.ok(!(await early).some((e) => e.kind === "error"))
    assert.equal(t.busy, null)
    assert.equal(lib.session(p).log.nodes.size, 3)
    const late = t.start(act("cut"))
    const cut = run(late)
    while (!t.attach()?.draft?.text) await new Promise((f) => setTimeout(f, 5))
    assert.equal(t.stop(), "halted")
    const halted = landed(await cut).turn
    assert.deepEqual([halted.input.text, halted.proseStatus], ["cut", "stopped"])
    assert.equal(t.stop(), null)
    assert.equal(lib.session(p).log.nodes.size, 4)

    // a failure nobody heard: kept for one attach, then gone; the player's line stands on the node it left failed
    const bad = Effect.runFork(Stream.runDrain(t.start({ kind: "advance", input: { text: "lost" } })))
    await Effect.runPromise(Fiber.interrupt(bad)) // gone before narrate fails
    // a card edit moves no session: the pending error stays for its attach, and every read is on the card as it stands
    const held = lib.session(p)
    lib.cards.install({ ...chat, title: "New edition" }, { via: "file" }, { replace: true })
    while (t.busy) await new Promise((f) => setTimeout(f, 5))
    assert.equal(lib.session(p), held)
    assert.equal(lib.session(p).meta.title, "New edition")
    lib.cards.install({ ...chat, title: "Final edition" }, { via: "file" }, { replace: true })
    const failed = lib.attach(p)
    assert.equal(lib.session(p), held)
    assert.equal(lib.session(p).meta.title, "Final edition")
    assert.equal(failed?.draft, null)
    const lost = lib.session(p).log.nodes.get(lib.session(p).log.head!)!
    assert.deepEqual([lost.input.text, lost.proseStatus, lib.session(p).log.nodes.size], ["lost", "failed", 5])
    const told = await Effect.runPromise(Stream.runCollect(failed.events))
    assert.deepEqual(
      told.map((e) => e.kind),
      ["error"],
    )
    assert.equal(lib.attach(p), undefined)

    // the persona: each story's own explicit 3-way choice (`card` | `persona` | `none`)
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
    lib.stories.patch(r, { persona: { kind: "persona", id: PersonaId.make("monk") } })
    await run(lib.turn(p).start(act("who")))
    assert.equal(seen.at(-1)!.includes("你是路过的行脚僧。"), false)
    await run(lib.turn(r).start(act("who")))
    assert.equal(seen.at(-1)!.includes("你是路过的行脚僧。"), true)
    assert.deepEqual(
      [
        lib.view(other.id, r).layer.names.user,
        lib.view(chat.id, p).layer.names.user,
        lib.view(chat.id).layer.names.user,
      ],
      ["行脚僧", undefined, undefined],
    )
    const s = lib.stories.create(chat.id, { persona: { kind: "persona", id: PersonaId.make("monk") } })
    const personaOf = (choice: { kind: string; id?: string }) => (choice.kind === "persona" ? choice.id! : null)
    assert.deepEqual(
      [p, q, s].map((id) => personaOf(lib.stories.list().find((x) => x.id === id)!.choices.persona)),
      [null, null, "monk"],
    )
    lib.stories.patch(s, { persona: { kind: "none" } })
    assert.deepEqual(
      [
        personaOf(lib.stories.list().find((x) => x.id === s)!.choices.persona),
        personaOf(lib.stories.list().find((x) => x.id === q)!.choices.persona),
      ],
      [null, null],
    )
  }
  // The install's default persona: the first persona made takes the mark; a new story on a card without its own
  // persona takes it as an explicit `{ kind: "persona", id }`; on a card with its own persona, a new story starts with
  // `{ kind: "card" }`; a change of default leaves running stories alone; deleting the default clears the mark.
  {
    const { persona: _persona, ...withoutPersona } = chat
    const plain: Card = { ...withoutPersona, id: CardId.make("plain") }
    const data = open(":memory:")
    const lib = library({ data: stocked(data, chat, plain), model })
    const personaOf = (choice: { kind: string; id?: string }) => (choice.kind === "persona" ? choice.id! : null)
    const persona = (id: number) => personaOf(lib.stories.list().find((x) => x.id === id)!.choices.persona)
    const marked = () => lib.personas.list().flatMap((p) => (p.default ? [p.id] : []))
    assert.equal(persona(lib.stories.create(plain.id)), null) // no persona yet
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
    lib.personas.put({ id: PersonaId.make("nun"), name: "尼", text: "你是山中的尼姑。" })
    assert.deepEqual(marked(), ["monk"]) // the first, and only the first
    const first = lib.stories.create(plain.id)
    assert.deepEqual([persona(first), persona(lib.stories.create(chat.id))], ["monk", null])
    assert.deepEqual(
      [personaOf(lib.view(plain.id).choices.persona), personaOf(lib.view(chat.id).choices.persona)],
      ["monk", null],
    )
    assert.deepEqual(lib.view(plain.id).choices.persona, { kind: "persona", id: "monk" })
    assert.deepEqual(lib.view(chat.id).choices.persona, { kind: "card" })
    assert.equal(lib.view(plain.id).layer.names.user, "行脚僧")
    const slot = (id: number) => lib.session(StoryId.make(id)).layer.frame.find((f) => f.id === "persona")!
    const worn = lib.stories.create(chat.id)
    assert.deepEqual([slot(worn).from, lib.session(worn).layer.names.user], ["card", undefined])
    lib.stories.patch(worn, { persona: { kind: "persona", id: PersonaId.make("monk") } })
    assert.deepEqual([slot(worn).from, slot(worn).persona?.text], ["story", "你是路过的行脚僧。"])
    lib.stories.patch(worn, { persona: { kind: "card" } })
    assert.equal(slot(worn).from, "card")
    // pre-story draft overrides default on create
    assert.equal(
      persona(lib.stories.create(chat.id, { persona: { kind: "persona", id: PersonaId.make("nun") } })),
      "nun",
    )
    assert.equal(persona(lib.stories.create(plain.id, { persona: { kind: "none" } })), null)
    // the mark moves; the running story keeps its persona
    lib.personas.put({ id: PersonaId.make("nun"), name: "尼", text: "你是山中的尼姑。", default: true })
    assert.deepEqual([marked(), persona(first), persona(lib.stories.create(plain.id))], [["nun"], "monk", "nun"])
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。", default: false }) // not the default: no-op
    assert.deepEqual(marked(), ["nun"])
    lib.personas.put({ id: PersonaId.make("nun"), name: "尼", text: "你是山中的尼姑。" }) // an edit with no word on the mark keeps it
    assert.deepEqual(marked(), ["nun"])
    lib.personas.del("nun")
    assert.deepEqual([marked(), persona(lib.stories.create(plain.id))], [[], null])
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。", default: true })
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。", default: false }) // cleared
    assert.deepEqual([marked(), personaOf(lib.view(plain.id).choices.persona)], [[], null])
  }
  // A persona deleted is gone from every story it was picked on; cards with their own persona fall back to `card`,
  // cards without fall back to `none`.
  {
    const data = open(":memory:")
    const lib = over(data)
    lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
    lib.personas.put({ id: PersonaId.make("nun"), name: "尼", text: "你是山中的尼姑。" })
    const [a, b] = [lib.stories.create(chat.id), lib.stories.create(chat.id)]
    lib.stories.patch(b, { persona: { kind: "persona", id: PersonaId.make("nun") } })
    lib.stories.patch(a, { persona: { kind: "none" } })
    assert.deepEqual(lib.view(chat.id, a).choices.persona, { kind: "none" })
    lib.stories.patch(a, { persona: { kind: "card" } })
    assert.deepEqual(lib.view(chat.id, a).choices.persona, { kind: "card" })
    assert.equal(lib.session(a).layer.frame.find((f) => f.persona)?.from, "card")
    lib.stories.patch(a, { persona: { kind: "persona", id: PersonaId.make("monk") } })
    lib.personas.del("monk")
    assert.deepEqual(lib.view(chat.id, a).choices.persona, { kind: "card" })
    assert.equal(lib.session(a).layer.frame.find((f) => f.persona)?.from, "card")
    const personaOf = (choice: { kind: string; id?: string }) => (choice.kind === "persona" ? choice.id! : null)
    assert.deepEqual(
      [a, b].map((id) => personaOf(lib.stories.list().find((x) => x.id === id)!.choices.persona)),
      [null, "nun"],
    )
    lib.personas.del("nun")
    assert.deepEqual(
      [a, b].map((id) => personaOf(lib.stories.list().find((x) => x.id === id)!.choices.persona)),
      [null, null],
    )
    // A pack the same way: off every story it hung on, and no longer the default; a card's view shows the default pack's
    // quick inputs before the harness's, and an open session reads the row on its next request.
    const starter = lib.packs.list().find((p) => p.default)!
    lib.packs.put({ id: "k", name: "K", snippets: [{ id: "kq", name: "kq", text: "Q" }], default: true })
    lib.packs.put({ id: "l", name: "L" })
    lib.stories.patch(a, { pack: PackId.make("k") })
    const quick = (ss: readonly { name: string }[]) => ss.some((x) => x.name === "kq")
    assert.equal(quick(lib.view(chat.id).layer.snippets), true)
    assert.equal(quick(lib.session(a).layer.snippets), true)
    assert.equal(lib.view(chat.id).choices.pack, "k")
    // Its 小剧场 too, and they name the block in an export; the session reads the row like the view.
    lib.packs.put({
      id: "k",
      name: "K",
      theaters: [{ id: "town", label: "T", text: "gossip", on: false }],
    })
    const town = (ps: readonly { id: string; label?: string | undefined }[]) => ps.find((x) => x.id === "town")?.label
    assert.equal(town(lib.view(chat.id).layer.theaters), "T")
    assert.equal(town(lib.session(a).layer.theaters), "T")
    assert.equal(town(lib.stories.export(a)!.theaters), "T")
    lib.packs.del("k")
    assert.deepEqual([lib.view(chat.id).choices.pack, lib.view(chat.id, a).choices.pack], [null, null])
    assert.equal(town(lib.view(chat.id).layer.theaters), undefined)
    assert.equal(quick(lib.view(chat.id).layer.snippets), false)
    assert.equal(quick(lib.session(a).layer.snippets), false)
    lib.packs.del("l")
    lib.packs.put(starter)
    // the install's default pack: listed marked, the mark not in its row, its fragment in the session under the card
    assert.deepEqual(
      lib.packs.list().map((r) => [r.id, r.default]),
      [["starter", true]],
    )
    const seeded = data.packs.list()[0]
    assert.equal("default" in seeded, false)
    lib.stories.patch(a, { pack: PackId.make("starter") })
    assert.ok(lib.session(a).layer.entries.some((f) => f.from === "starter" && f.text === seeded.entries![0].text))
    // the names of the ranks, those before included, are not a pack's to take
    for (const id of ["local", "card", "base", "harness"])
      assert.throws(() => lib.packs.put({ id, name: "x" }), /reserved/)
    assert.throws(() => lib.packs.put({ id: "a/b", name: "x" }), /no \//) // it would alias another pack's entries
    // deleted, the mark goes with it and nothing stands in; a pack is marked only when told, never for being the only one;
    // `default: false` clears its own mark alone
    lib.packs.del("starter")
    assert.equal(data.packs.default(), null)
    assert.equal(
      lib.session(a).layer.frame.some((f) => f.from === "starter"),
      false,
    )
    lib.packs.put({ id: "m", name: "M" })
    assert.equal(data.packs.default(), null)
    lib.packs.put({ id: "m", name: "M", default: true })
    assert.deepEqual(lib.packs.list(), [{ id: "m", name: "M", default: true }])
    lib.packs.put({ id: "n", name: "N", default: false })
    lib.packs.put({ id: "m", name: "M" })
    assert.equal(data.packs.default(), "m")
    lib.packs.put({ id: "m", name: "M", default: false })
    assert.equal(data.packs.default(), null)
  }
})

// The vault: a value goes in once and comes back only as a hint (first six, last four; none of a short key), except on
// the one reveal. A write with a value and no type reads the type off the key: an OAuth token is a bearer, anything else
// a key; a rename without a value keeps the type it had.
test("The vault: a value goes in once and comes back only as a hint (first six, last four; none of a short key)", () => {
  const lib = library({ data: stocked(open(":memory:"), chat) })
  const VALUE = "sk-test-0123456789abcdef"
  const made = lib.secrets.add({ name: "Relay key", type: "api_key", value: VALUE })
  assert.deepEqual(made, { id: made.id, name: "Relay key", type: "api_key", hint: "sk-tes****cdef" })
  assert.ok(!JSON.stringify(lib.secrets.list()).includes(VALUE))
  assert.equal(lib.secrets.value(made.id), VALUE)
  const NEXT = "sk-next-9876543210fedcba"
  lib.secrets.set(made.id, { name: "Relay key", type: "auth_token", value: NEXT })
  assert.deepEqual(lib.secrets.list(), [{ id: made.id, name: "Relay key", type: "auth_token", hint: "sk-nex****dcba" }])
  const typeOf = () => lib.secrets.list()[0].type
  lib.secrets.set(made.id, { name: "Relay key", value: "sk-ant-oat01-abcdefghij" })
  assert.equal(typeOf(), "auth_token")
  lib.secrets.set(made.id, { name: "Renamed" })
  assert.deepEqual([typeOf(), lib.secrets.value(made.id)], ["auth_token", "sk-ant-oat01-abcdefghij"])
  lib.secrets.set(made.id, { name: "Relay key", value: "user_0123456789abcdef" })
  assert.equal(typeOf(), "api_key")
  const untyped = lib.secrets.add({ name: "Oat", value: "sk-ant-oat01-0123456789" })
  assert.equal(untyped.type, "auth_token")
  assert.equal(lib.secrets.add({ name: "Short", value: "short" }).hint, "****")
  assert.throws(() => lib.secrets.set(SecretId.make("none"), { name: "x" }), /no secret none/)
  lib.secrets.del(untyped.id)
  assert.equal(lib.secrets.value(untyped.id), undefined)
})

test("Worldkeeper plans both lookup and record from the bound model's tool support (#366)", () => {
  const data = open(":memory:")
  const lib = library({ data: stocked(data, chat), model })
  const story = lib.stories.create(chat.id)
  const planned = () => {
    const { plan } = lib.storyView(story)
    assert.ok(plan && "stages" in plan)
    return [plan.stages.lookup, plan.from.lookup, plan.stages.record, plan.from.record]
  }
  const automatic = ["agent", "default", "agent", "default"]
  assert.deepEqual(planned(), automatic)
  lib.providers.put({
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: false, // off and without a key: what its models can do is still known
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: "http://localhost:1" } },
    models: [{ id: ModelId.make("m") }, { id: ModelId.make("plain"), capabilities: { tools: false } }],
  })
  const pair = (id: string) => ({ provider: ProviderId.make("relay"), model: ModelId.make(id) })
  lib.agents.set("builtin:worldkeeper", onWorks("builtin:worldkeeper", { model: pair("plain") }))
  assert.deepEqual(planned(), ["direct", "default", "direct", "default"])
  lib.agents.set("builtin:worldkeeper", {
    works: { lookup: { model: pair("m") }, record: { model: pair("plain") } },
  })
  assert.deepEqual(planned(), ["agent", "default", "direct", "default"], "each work by its own model")
  lib.agents.set("builtin:worldkeeper", {})
  assert.deepEqual(planned(), automatic)
})

test("a work runs on the model set on it, else on one handed in whole, and leaves the install budget independent", () => {
  const data = open(":memory:")
  data.secrets.put({ id: SecretId.make("k"), name: "K", type: "api_key", value: "v" })
  const relay = {
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible" as const,
    endpoints: { "openai-compatible": { url: "http://localhost:1" } },
    secret: SecretId.make("k"),
    models: [{ id: ModelId.make("m") }, { id: ModelId.make("n") }],
  }
  const lib = library({ data: stocked(data, chat), model })
  const on = (m: Model) => (m.model === env.model ? "env" : (m.model as { modelId: string }).modelId)
  const pair = (id: string) => ({ provider: relay.id, model: ModelId.make(id) })
  const narrator = "builtin:narrator"
  const keeper = "builtin:worldkeeper"
  const assignments = () => [lib.agents.get(narrator).delta, lib.agents.get(keeper).delta]
  const told = (own: WorkDelta) => ({ works: { narrate: own } })
  const kept = (own: WorkDelta) => ({ works: { lookup: own } })
  assert.equal(on(lib.model(narrator, "narrate")), "env")
  assert.deepEqual(lib.budget(), windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS }))
  assert.equal(lib.budget().ceiling, 128_000)
  lib.providers.put(relay)
  lib.agents.set(narrator, told({ model: pair("m") }))
  lib.agents.set(keeper, kept({ model: pair("n") }))
  assert.deepEqual([on(lib.model(keeper, "lookup")), on(lib.model(narrator, "narrate"))], ["n", "m"])
  assert.deepEqual(lib.budget(), windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS }))
  lib.setBudget({ ceiling: 6000 })
  assert.deepEqual([lib.budget().ceiling, lib.budget().from], [6000, "install"])
  lib.setBudget({ ceiling: null })
  assert.deepEqual([lib.budget().ceiling, lib.budget().from], [null, "install"])
  lib.setBudget(undefined)
  assert.equal(lib.budget().ceiling, 128_000)
  assert.deepEqual(assignments(), [told({ model: pair("m") }), kept({ model: pair("n") })])
  const story = lib.stories.create(chat.id)
  const session = lib.session(story)
  for (let i = 0; i < 100; i++) laid(session, { text: "opening" })
  lib.storyView(story) // the execution plan reads role capabilities once per configuration
  const agents = data.agents.list,
    budget = data.budget.read,
    getProvider = data.providers.get,
    stories = data.stories.list
  const unexpected = (): never => assert.fail("a warm view or a snapshot must not reload settings or list stories")
  data.agents.list = unexpected
  data.budget.read = unexpected
  data.providers.get = unexpected
  data.stories.list = unexpected
  assert.equal(lib.exists(story), true)
  assert.equal(lib.exists(StoryId.make(999)), false)
  assert.equal(lib.storyView(story).id, chat.id)
  assert.equal(session.snapshot().nodes.length, 100)
  // The view's window comes from its one batch. A snapshot needs no plan, even after an unrelated write.
  data.agents.write(keeper, {})
  assert.equal(session.snapshot().nodes.length, 100)
  data.agents.list = agents
  data.budget.read = budget
  data.providers.get = getProvider
  data.stories.list = stories
  assert.equal(on(lib.model(keeper, "lookup")), "env", "the Narrator's model is its own")
  lib.agents.set(keeper, kept({ model: pair("n") }))
  const pinned = library({ data: stocked(data, chat), model, pinned: true })
  assert.deepEqual([on(pinned.model(keeper, "lookup")), pinned.budget().ceiling], ["env", 128_000])
  assert.throws(() => library({ data: stocked(open(":memory:"), chat) }).model(narrator, "narrate"), NoModel)

  lib.providers.put({ ...relay, enabled: false })
  assert.throws(() => lib.model(narrator, "narrate"), /provider "Relay": disabled/)
  assert.deepEqual(assignments(), [told({ model: pair("m") }), kept({ model: pair("n") })])
  lib.providers.put({ ...relay, enabled: false, models: [{ id: ModelId.make("n") }] })
  assert.deepEqual(assignments(), [{}, kept({ model: pair("n") })])
  lib.agents.set(narrator, told({ model: pair("n") }))
  lib.providers.del(relay.id)
  assert.deepEqual(assignments(), [{}, {}])
  assert.equal(on(lib.model(narrator, "narrate")), "env")

  // A stray legacy model hat is ignored. Removing a provider leaves each role's hat selection intact.
  const legacy = { id: ModelId.make("m"), hat: "legacy" }
  lib.providers.put({ ...relay, models: [legacy, { id: ModelId.make("n") }] })
  const main = HatId.make("h-main")
  const own = HatId.make("h-own")
  lib.hats.put({ id: main, name: "Main" })
  lib.hats.put({ id: own, name: "Own" })
  lib.agents.set(narrator, told({ model: pair("m"), hat: main }))
  lib.agents.set(keeper, kept({ model: pair("n"), hat: own }))
  lib.hats.del(own)
  assert.deepEqual(assignments(), [told({ model: pair("m"), hat: main }), kept({ model: pair("n") })])
  lib.providers.del(relay.id)
  assert.deepEqual(assignments(), [told({ hat: main }), {}])
})

test("each work has its own model and no other's; a model or a Hat gone goes from every work that had it", () => {
  const lib = library({ data: stocked(open(":memory:"), chat) })
  const relay = {
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible" as const,
    endpoints: { "openai-compatible": { url: "http://localhost:1" } },
    secret: lib.secrets.add({ name: "K", type: "api_key", value: "v" }).id,
    models: ["m", "s", "own"].map((id) => ({ id: ModelId.make(id) })),
  }
  const pair = (id: string) => ({ provider: relay.id, model: ModelId.make(id) })
  const works = lib.agents.list().flatMap((role) => languageWorks(role.definition).map((w) => [role.definition.id, w]))
  assert.equal(works.length, 14)
  /** The works that have a model, each with its name; one that has none says which it is. */
  const runs = () =>
    Object.fromEntries(
      works.flatMap(([agent, work]) => {
        try {
          return [[`${agent.slice(8)}.${work}`, (lib.model(agent, work).model as { modelId: string }).modelId]]
        } catch (e) {
          assert.ok(e instanceof NoModel)
          assert.deepEqual([e.agent, e.work], [agent, work])
          return []
        }
      }),
    )
  const main = HatId.make("h-main")
  const second = HatId.make("h-second")
  lib.providers.put(relay)
  for (const id of [main, second]) lib.hats.put({ id, name: id })
  assert.deepEqual(runs(), {})
  lib.agents.set("builtin:narrator", { works: { narrate: { model: pair("m"), hat: main, effort: "high" } } })
  assert.deepEqual(runs(), { "narrator.narrate": "m" }, "its own polish has none, nor has any other role")
  assert.equal(
    lib.model("builtin:narrator", "narrate").effort,
    undefined,
    "a model is a model; the effort is the work's",
  )
  const { revision } = lib.agents.get("builtin:sweep")
  lib.agents.set("builtin:narrator", {
    works: { narrate: { model: pair("m"), hat: main }, polish: { model: pair("s"), hat: second } },
  })
  lib.agents.set("builtin:worldkeeper", { works: { record: { model: pair("s"), hat: second } } })
  assert.deepEqual(runs(), { "narrator.narrate": "m", "narrator.polish": "s", "worldkeeper.record": "s" })
  assert.equal(lib.agents.get("builtin:sweep").revision, revision)
  lib.hats.del(second)
  assert.deepEqual(lib.agents.get("builtin:worldkeeper").delta, { works: { record: { model: pair("s") } } })
  lib.providers.put({ ...relay, models: [{ id: ModelId.make("m") }] })
  assert.deepEqual(lib.agents.get("builtin:worldkeeper").delta, {})
  assert.deepEqual(lib.agents.get("builtin:narrator").delta, { works: { narrate: { model: pair("m"), hat: main } } })
  assert.deepEqual(runs(), { "narrator.narrate": "m" })
})

// Listings and probes against a stub upstream that speaks openai-compatible: the key rides to the upstream; endpoints
// on one listing URL are one request; a listing that fails is left out while another answers, all failing is the
// error; a model only another host lists goes under that host's format; a dead endpoint is a probe of status 0 with
// the socket's code; an address that answers with no listing is reached, not ok; a provider's configuration throws.
test("Listings and probes against a stub upstream that speaks openai-compatible: the key rides to the upstream", async () => {
  const VALUE = "sk-test-0123456789abcdef"
  const seen: string[] = []
  const bodies: Record<string, unknown>[] = []
  const chunk = (delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  const upstream = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`)
    if (req.url === "/v1/models")
      return void res.end(JSON.stringify({ data: [{ id: "m" }, { id: "n", supported_endpoints: ["/messages"] }] }))
    if (req.method === "GET") return void res.end("<!doctype html><title>not an api</title>") // a reverse proxy's page
    let s = ""
    req.on("data", (c) => (s += c))
    req.on("end", () => {
      bodies.push(JSON.parse(s))
      if (JSON.parse(s).stream) {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.end(chunk({ role: "assistant", content: "ROUTED" }, null) + chunk({}, "stop") + "data: [DONE]\n\n")
      } else
        res.end(
          JSON.stringify({
            id: "c",
            object: "chat.completion",
            created: 0,
            model: "m",
            choices: [{ index: 0, message: { role: "assistant", content: "o" }, finish_reason: "length" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        )
    })
  }).listen(0)
  const up = at(upstream)
  const dead = createServer().listen(0)
  const deadUrl = at(dead)
  dead.close()
  const host = createServer((_, res) => res.end(JSON.stringify({ data: [{ id: "o" }, { id: "m" }] }))).listen(0)
  const hostUrl = at(host)
  const lib = library({ data: stocked(open(":memory:"), chat), model })
  const made = lib.secrets.add({ name: "Relay key", type: "api_key", value: VALUE })
  const relay = {
    id: ProviderId.make("relay"),
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible" as const,
    endpoints: { "openai-compatible": { url: up } } as Record<string, { url: string }>,
    secret: made.id,
    models: [{ id: ModelId.make("m") }],
  }
  const put = (p: Partial<typeof relay> & { secret?: string }) => lib.providers.put({ ...relay, ...p })
  try {
    put({})
    // `n` is off the default protocol by the upstream's word, but the provider has no endpoint on it: no format yet
    assert.deepEqual(await lib.providers.models("relay"), [{ id: "m" }, { id: "n" }])
    assert.ok(seen.at(-1)!.endsWith(`Bearer ${VALUE}`))
    const listed = await lib.providers.test("relay")
    assert.deepEqual(
      [listed.length, listed[0].formats, listed[0].url, listed[0].status, listed[0].ok, typeof listed[0].ms],
      [1, ["openai-compatible"], `${up}/v1/models`, 200, true, "number"],
    )
    const thinking = { id: ModelId.make("m"), effort: "high" as const }
    put({ models: [thinking] })
    const asked = await lib.providers.test("relay", "m")
    // the probe steps explicit effort down via `utilityText` (`minEffort`) and names no ceiling of its own
    assert.deepEqual([bodies.at(-1)!.max_tokens, bodies.at(-1)!.reasoning_effort], [undefined, "low"])
    assert.deepEqual(
      [asked.length, asked[0].formats, asked[0].url, asked[0].method, asked[0].status, asked[0].ok],
      [1, ["openai-compatible"], `${up}/v1/chat/completions`, "POST", 200, true],
    )
    // three endpoints, two on one address: one listing request per distinct URL, the default's first; the dead one is
    // left out of the listing while the shared address answers, and is a probe of its own; `n` now has an endpoint
    put({ endpoints: { "openai-compatible": { url: up }, anthropic: { url: up }, gemini: { url: deadUrl } } })
    assert.deepEqual(await lib.providers.models("relay"), [{ id: "m" }, { id: "n", format: "anthropic" }])
    const probes = await lib.providers.test("relay")
    assert.deepEqual(
      probes.map((p) => [p.formats, p.url, p.status, p.ok, p.code]),
      [
        [["openai-compatible", "anthropic"], `${up}/v1/models`, 200, true, undefined],
        [["gemini"], `${deadUrl}/v1beta/models`, 0, false, "ECONNREFUSED"],
      ],
    )
    assert.equal(seen.filter((s) => s.startsWith("GET /v1/models")).length, 4) // one request for the shared address
    assert.match(probes[1].error!, /ECONNREFUSED/)
    put({ endpoints: { "openai-compatible": { url: `${up}/x` } } })
    const [page] = await lib.providers.test("relay")
    assert.deepEqual([page.status, page.ok, page.error], [200, false, "model listing failed: not JSON"])
    // two hosts: a model only the other host lists, with no word of its own on formats, goes under that host's format;
    // one both list is on the default and gets none
    put({ endpoints: { "openai-compatible": { url: up }, anthropic: { url: hostUrl } } })
    assert.deepEqual(await lib.providers.models("relay"), [
      { id: "m" },
      { id: "n", format: "anthropic" },
      { id: "o", format: "anthropic" },
    ])
    put({ endpoints: { "openai-compatible": { url: deadUrl } } })
    await assert.rejects(lib.providers.models("relay")) // every listing failing is the error, not an empty list
    put({ secret: undefined })
    await assert.rejects(lib.providers.test("relay"), /provider "Relay": no key/)
  } finally {
    upstream.close()
    host.close()
  }
})

// The listing and the test against aimock's native Anthropic surface (anthropic-version enforced): the listing answers
// the catalog, the test answers the Trace of the fetch it made, the listing's without a model, a few tokens'
// /v1/messages with one, a disabled provider probed all the same.
test("The listing and the test against aimock's native Anthropic surface (anthropic-version enforced)", async () => {
  const mock = new LLMock({ port: 0, policy: { requiredHeaders: "enforce", modelCatalog: "native" } })
  mock.on({ model: "claude-haiku-5-5" }, { content: "ok" })
  await mock.start()
  const data = open(":memory:")
  data.secrets.put({ id: SecretId.make("k"), name: "K", type: "api_key", value: "test-key" })
  data.providers.put({
    id: ProviderId.make("a"),
    name: "A",
    enabled: false, // a probe does not need it switched on
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: mock.url } },
    secret: SecretId.make("k"),
    models: [],
  })
  const lib = library({ data: stocked(data, chat), model })
  try {
    assert.deepEqual(await lib.providers.models("a"), [{ id: "claude-haiku-5-5" }])
    const [listed] = await lib.providers.test("a")
    assert.deepEqual(
      [listed.url, listed.method, listed.status, listed.ok, typeof listed.ms],
      [`${mock.url}/v1/models`, "GET", 200, true, "number"],
    )
    const [asked] = await lib.providers.test("a", "claude-haiku-5-5")
    assert.deepEqual([asked.url, asked.method, asked.status, asked.ok], [`${mock.url}/v1/messages`, "POST", 200, true])
    // a model the mock does not know: the request went (the trace's URL and status), the answer was no
    const [refused] = await lib.providers.test("a", "claude-none")
    assert.deepEqual([refused.url, refused.method, refused.ok], [`${mock.url}/v1/messages`, "POST", false])
    assert.ok(refused.status >= 400 && typeof refused.error === "string" && refused.error.length > 0)
  } finally {
    await mock.stop()
  }
})

// A hat's name is the player's handle on it in every menu: a write under a name another hat holds is numbered
// (library.ts `uniqueAssetName`), compared trimmed; the same hat rewritten, or renamed back onto its own name, keeps it.
test("A hat's name is the player's handle on it in every menu: a write under a name another hat holds is numbered", () => {
  const lib = library({ data: open(":memory:"), model })
  const names = () => lib.hats.list().map((h) => [h.id, h.name])
  lib.hats.put({ id: HatId.make("a"), name: "新模板" })
  lib.hats.put({ id: HatId.make("b"), name: "新模板" })
  lib.hats.put({ id: HatId.make("c"), name: " 新模板 " })
  assert.deepEqual(names(), [
    ["a", "新模板"],
    ["b", "新模板 2"],
    ["c", "新模板 3"],
  ])
  lib.hats.put({ id: HatId.make("a"), name: "新模板", narrate: { head: [{ role: "system", text: "继续" }] } })
  lib.hats.put({ id: HatId.make("b"), name: "新模板" })
  assert.deepEqual(names(), [
    ["a", "新模板"],
    ["b", "新模板 2"],
    ["c", "新模板 3"],
  ])
  assert.deepEqual(lib.hats.list()[0].narrate, { head: [{ role: "system", text: "继续" }] })
  lib.hats.put({ id: HatId.make("c"), name: "B" })
  lib.hats.put({ id: HatId.make("a"), name: "B" })
  assert.deepEqual(names(), [
    ["c", "B"],
    ["a", "B 2"],
    ["b", "新模板 2"],
  ])
})

test("Stopping or skipping a slow record keeps the prose; a skip broadcasts the node before the stream closes", async () => {
  for (const skip of [false, true]) {
    let entered!: () => void
    const ready = new Promise<void>((r) => {
      entered = r
    })
    const M = fake((o) => {
      const doc = readStage(o)
      const answer = defaultAnswer(doc, { notes: "", scene: { place: "P", present: [] }, people: [] })
      if (doc.phase === "record") return { ...answer, delay: 30 }
      return answer
    })
    const filed: Call[] = []
    const store: Store = { read: () => undefined, write: (_c, _log, meta) => void filed.push(...(meta?.calls ?? [])) }
    const S = makeSession({ card: chat, rows: () => ({}), model: () => M, store })
    const T = makeTurn(
      S,
      openLogbook().turn(StoryId.make(1), () => ({ card: "chat" })),
    )
    const done = Effect.runPromise(
      Stream.runCollect(
        T.start({ kind: "advance", input: { text: "wait" } }).pipe(
          Stream.tap((e) =>
            Effect.sync(() => {
              if (e.kind === "stage" && e.phase === "record") entered()
            }),
          ),
        ),
      ),
    )
    await ready
    const id = S.log.head!
    assert.equal(T.attach()!.draft, null)
    if (skip) await Effect.runPromise(Stream.runDrain(T.start({ kind: "skipStage", node: id, stage: "record" })))
    else assert.equal(T.stop(), "halted")
    const events = await done
    // a skip writes skipped; a stop cuts the record and writes nothing for it
    assert.equal(S.log.nodes.get(id)!.stages?.record?.status, skip ? "skipped" : undefined)
    if (skip) assert.ok(events.some((e) => e.kind === "change" && e.node?.turn.stages?.record?.status === "skipped"))
    assert.ok(filed.some((e: any) => e.phase === "record" && e.out.status === "cancelled")) // filed by the session's store
    // a skip ends on the change that writes it; a stop on the cut call, which the store has filed under the node
    assert.equal(events.at(-1)?.kind, skip ? "change" : "call")
    assert.equal(T.busy, null)
  }
})

// A dynamic passage narrates after its parent has settled. Its node is written before it narrates, committing the
// parent's passage: a skip of that passage then has nothing to decline and is refused, and the passage lands.
test("A dynamic passage narrates after its parent has settled", async () => {
  const S = makeSession({
    card: { ...chat, passages: [{ when: { all: [] }, note: "New chapter" }] },
    rows: () => ({}),
    model: () => fake((o) => ({ ...defaultAnswer(readStage(o), canned), delay: 12 })),
  })
  const T = makeTurn(S, (_, events) => events)
  let skipped: number | undefined
  const events = await Effect.runPromise(
    Stream.runCollect(
      T.start({ kind: "advance", input: { text: "go" } }).pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            const parent = e.kind === "stage" && e.phase === "narrate" ? e.draft?.parent : undefined
            if (parent === undefined || parent === null || skipped !== undefined) return
            skipped = parent
            assert.equal(S.log.nodes.get(parent)?.stages?.passage?.status, "committed")
            assert.throws(() => T.start({ kind: "skipStage", node: parent, stage: "passage" }), { _tag: "tavern/Busy" })
          }),
        ),
      ),
    ),
  )
  assert.ok(skipped !== undefined)
  assert.equal(S.log.nodes.get(NodeId.make(skipped))?.stages?.passage?.status, "committed")
  assert.ok(events.some((e) => e.kind === "change" && e.node?.turn.passage && e.node.turn.proseStatus === "generated"))
  assert.equal(T.busy, null)
  assert.equal(S.log.nodes.size, 2)
})

// Lookup uses the saved decision connection on the next turn, including after a configuration edit.
test("lookup reads the current decision connection and files its fallback call", async () => {
  const guarded: Card = {
    ...chat,
    id: CardId.make("lookup"),
    lore: [{ id: "x", text: "Catalog entry.", activation: "on_demand" }],
  }
  const M = fake((o) => defaultAnswer(readStage(o), canned))
  const lib = library({ data: stocked(open(":memory:"), guarded), model: () => M })
  const key = lib.secrets.add({ name: "D", value: "decision-test-key" })
  const decId = ProviderId.make("dec-google")
  const decModel = ModelId.make("gemini-decision-1")
  const dec = {
    id: decId,
    name: "Google Decisions",
    enabled: false,
    format: "google",
    models: [decModel],
    url: "http://127.0.0.1:1/v1beta",
  } as const
  lib.decision.put({ ...dec, enabled: true, secret: key.id })
  lib.decision.setActive({ provider: decId, model: decModel })
  lib.decision.put({ ...dec, enabled: false, secret: key.id })
  const id = lib.stories.create(guarded.id)
  const checks = async (parent: NodeId | null) => {
    const es = [
      ...(await Effect.runPromise(
        Stream.runCollect(lib.turn(id).start({ kind: "advance", parent, input: { text: "go" } })),
      )),
    ]
    const node = es.flatMap((e) => (e.kind === "change" && e.node ? [e.node.id] : [])).at(-1)!
    const calls = lib.calls(id).list()[node]
    return { node, calls: calls.filter((c) => c.phase === "lookup") }
  }
  const off = await checks(null)
  assert.deepEqual(
    off.calls.map((c) => c.via),
    [undefined],
  )
  lib.decision.put({ ...dec, enabled: true, secret: key.id })
  const on = await checks(off.node)
  assert.deepEqual(
    on.calls.map((c) => c.via),
    ["decision", undefined],
  )
  assert.equal((on.calls[0].out as { verdict: string }).verdict, "escalate")
  assert.ok((on.calls[0].out as { error?: string }).error)
  // the trace is the calls whole: the fast pass's verdict and the LLM check's messages
  const traced = lib.trace(id, on.node)
  const checked = traced.filter((c) => c.phase === "lookup")
  assert.equal((checked[0].out as { verdict: string }).verdict, "escalate")
  assert.ok(checked[1].msgs.length > 0)
  lib.decision.put({ ...dec, enabled: true })
  const missingKey = await checks(on.node)
  assert.deepEqual(
    missingKey.calls.map((c) => c.via),
    ["decision", undefined],
  )
  assert.equal(missingKey.calls[0].fault?.code, "provider-no-key")
  lib.decision.put({ ...dec, enabled: false, secret: key.id })
  const disabled = await checks(missingKey.node)
  assert.ok(disabled.calls.some((c) => !c.via))
  assert.ok(disabled.calls.every((c) => c.via !== "decision"))
  // Disabling preserves active selection; removing the active model or deleting the secret cleans up cleanly.
  assert.deepEqual(lib.decision.read().active, { provider: decId, model: decModel })
  lib.secrets.del(key.id)
  assert.equal(lib.decision.get(decId)?.secret, undefined)
  lib.decision.put({ ...dec, models: [] })
  assert.equal(lib.decision.read().active, null)
  lib.decision.put({ ...dec, enabled: true, models: [decModel] })
  lib.decision.setActive({ provider: decId, model: decModel })
  lib.decision.del(decId)
  assert.equal(lib.decision.read().active, null)
  assert.deepEqual(lib.decision.read().providers, [])
})

// A story's metadata patch is checked whole and written at once: a refused reference leaves every field as it was,
// the fields before it included; a stranger is no story whatever its fields name.
test("a multi-field story patch with a refused reference changes nothing", () => {
  const data = stocked(open(":memory:"), chat)
  const lib = library({ data, model })
  lib.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
  const story = lib.stories.create(chat.id)
  const before = lib.stories.list().find((s) => s.id === story)
  const refused = (change: Parameters<typeof lib.stories.patch>[1], message: string) =>
    assert.throws(
      () => lib.stories.patch(story, change),
      (e) => e instanceof InvalidRequest && e.message === message,
    )
  refused(
    {
      pack: player.pack!.id,
      title: "渡口",
      starred: true,
      persona: { kind: "persona", id: PersonaId.make(" ghost", { disableChecks: true }) },
    },
    "Invalid persona ID",
  )
  refused(
    {
      title: "渡口",
      starred: true,
      persona: { kind: "persona", id: PersonaId.make("monk") },
      pack: PackId.make("nowhere"),
    },
    "no pack nowhere",
  )
  assert.deepEqual(
    lib.stories.list().find((s) => s.id === story),
    before,
  )
  assert.throws(
    () =>
      lib.stories.patch(StoryId.make(999), {
        pack: PackId.make("nowhere"),
        persona: { kind: "persona", id: PersonaId.make(" ghost", { disableChecks: true }) },
      }),
    NoStory,
  )
  const patched = lib.stories.patch(story, {
    pack: null,
    title: " 渡口 ",
    starred: true,
    persona: { kind: "persona", id: PersonaId.make("monk") },
  })
  assert.deepEqual(
    [patched.choices.pack, patched.title, patched.starred, patched.choices.persona],
    [null, "渡口", true, { kind: "persona", id: "monk" }],
  )
  assert.deepEqual(
    lib.stories.list().find((s) => s.id === story),
    patched,
  )
})
