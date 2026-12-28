import { wearing } from "../support/wearing.ts"
import { laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import { HatId, PackId, ProductId } from "../src/ids.ts"
// Names across authored content, model requests and persisted player input.
import { fake, type Message } from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { decodeCard, type Card } from "../src/card.ts"
import { decodeLayer, decodeLocal, resolve, type Layer, type Rows } from "../src/layer.ts"
import { expand, holes, Names } from "../src/names.ts"
import { makeSession, type Event } from "../src/session.ts"
import { chat, loadCard, plain } from "./cards/index.ts"
import { defaultAnswer, readStage, submit } from "../support/script.ts"

test("The pure functions", () => {
  assert.equal(expand("{{char}} 与 {{ user }}，{{char}}", { char: "依瑞丝", user: "阿青" }), "依瑞丝 与 阿青，依瑞丝")
  assert.equal(expand("{{char}} {{x}}", { char: "依瑞丝" }), "依瑞丝 {{x}}")
  assert.equal(expand("{{char}} {{ x }}", { char: "依瑞丝" }), "依瑞丝 {{ x }}")
  assert.equal(expand("no holes", {}), "no holes")
  assert.equal(expand("{{constructor}}", {}), "{{constructor}}") // own keys only
  assert.equal(expand("{{a}}", { a: "$& {{b}}", b: "x" }), "$& {{b}}") // one pass, a value is taken literally
  assert.deepEqual(holes("{{b}} {{a}} {{ b }} {{setvar::x::1}} {{1x}}"), ["b", "a"])
})

test("The value's lock, at every layer's boundary", () => {
  const names = Schema.decodeUnknownSync(Names)
  assert.deepEqual(names({ char: "依瑞丝" }), { char: "依瑞丝" })
  for (const bad of ["两\n行", "两\r行", "含 {{x}} 洞", "{{"]) {
    assert.throws(() => names({ char: bad }))
    assert.throws(() => decodeLocal({ id: "local", name: "L", card: "c", names: { char: bad } }))
    assert.throws(() => decodeLayer({ id: "p", name: "P", names: { char: bad } }))
    assert.throws(() => decodeCard({ ...chat, names: { char: bad } }))
  }
})

const persona = { name: "阿青", text: "P {{user}}" }

test("A session: known and unknown names at each entry point", async () => {
  const card: Card = {
    ...chat,
    names: { char: "依瑞丝" },
    greetings: [{ text: "G {{char}}" }],

    fiction: [{ id: "a", text: "FICTION {{char}}" }],
    lore: [
      {
        id: "li",
        layers: ["LORE {{char}}.", "DEEP {{char}}."],
        sections: [{ id: "s", text: "SECTION {{char}}." }],
        unlock: [{ all: [] }, { all: [] }],
        offer: { any: [] },
      },
      { id: "held", layers: ["HELD {{given}}."], unlock: { all: [] }, offer: { any: [] } },
      { activation: "always" as const, id: "style", text: "FRAME {{char}}" },
    ],
    theaters: [
      { id: ProductId.make("kept"), text: "ASK {{char}}" },
      { id: ProductId.make("blk"), text: "BLOCK {{char}}" },
    ],
  }
  const pack: Layer = {
    id: PackId.make("pk"),
    name: "PK",
    names: { place: "贝克兰德" },
    entries: [
      { id: "x", text: "ENTRY {{place}}." },
      { id: "y", text: "ENTRY-NO {{missing}}." },
      { activation: "always" as const, id: "setting", text: "PACK {{place}}" },
    ],

    theaters: [
      { id: ProductId.make("town"), text: "TOWN {{place}}", on: true },
      { id: ProductId.make("gone"), text: "TOWN-NO {{missing}}", on: true },
    ],
  }
  const local = { id: "local", name: "local", card: card.id }
  const player: Rows = {
    pack: {
      ...pack,
      entries: [
        ...pack.entries!,
        { activation: "always" as const, id: "t", text: "TAIL {{char}}", at: "tail" },
        { activation: "always" as const, id: "u", text: "TAIL-NO {{missing}}", at: "tail" },
      ],
    },
    local: { ...local, names: { given: "玩家给的" } },
    persona,
  }
  let rows = player
  const scripted = fake((o) => {
    const doc = readStage(o)
    if (doc.phase === "lookup") {
      const refs = o.prompt.some((m) => m.role === "tool") ? [] : (picks.shift() ?? [])
      const ids = refs.map((id) => `${id.includes("/") ? "pack" : "card"}:${id}`)
      return doc.tools.includes("code_run")
        ? {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: { code: `return { kind: "commit", value: { deliver: ${JSON.stringify(ids)} } }` },
              },
            ],
          }
        : submit(doc, { deliver: ids })
    }
    if (doc.phase === "narrate") return prose
    return defaultAnswer(doc, canned)
  })
  const session = () =>
    makeSession({
      card,
      rows: () => rows,
      model: () => scripted,
      agents: () => wearing("h", ["narrator", "worldkeeper"]),
      hat: (id) => ({
        id: HatId.make(id),
        name: id,
        narrate: {
          head: [
            { role: "system", text: "HAT {{char}}" },
            { role: "system", text: "HAT-NO {{missing}}" },
          ],
          tail: [{ role: "system", text: "HATTAIL {{char}}" }],
        },
        review: { head: [{ role: "system", text: "REVIEW {{char}}" }] },
      }),
    })
  const S = session()
  // the opening is stored expanded; a hole nothing fills stays in it as written
  const root = laid(S, card.greetings[0]).node!
  assert.deepEqual(root.turn.reply, [{ type: "text", text: "G 依瑞丝" }])
  const open = laid(session(), { text: "G {{char}} {{missing}}" }).node!
  assert.deepEqual(open.turn.reply, [{ type: "text", text: "G 依瑞丝 {{missing}}" }])
  picks.push(["li", "li#s", "pk/x"])
  const first = await collect(S.perform({ kind: "advance", parent: root.id, input: { text: "{{char}} typed" } }))
  const narrate = doc(first, "narrate")
  for (const s of [
    "FRAME 依瑞丝",
    "FICTION 依瑞丝",
    "PACK 贝克兰德",
    "P 阿青", // the persona slot, its name in `user`
    "TAIL 依瑞丝",
    "HAT 依瑞丝",
    "HATTAIL 依瑞丝",
    "LORE 依瑞丝.", // layer text, told
    "DEEP 依瑞丝.",
    "SECTION 依瑞丝.", // a section, expanded like a layer
    "ENTRY 贝克兰德.", // a pack's entry
    "G 依瑞丝", // the stored opening, as history
  ])
    assert.ok(has(narrate, s), s)
  // Unknown names survive in both hat and pack messages.
  assert.ok(has(narrate, "TAIL-NO {{missing}}"))
  assert.ok(has(narrate, "HAT-NO {{missing}}"))
  assert.ok(has(narrate, "依瑞丝 typed"))
  // Lookup no longer enumerates the catalog (including unavailable/unexpanded entries).
  assert.ok(!doc(first, "lookup").some((m) => m.includes("Index:")))
  // Both theater products run and the review hat sees the same names.
  const record = doc(first, "record")
  assert.ok(has(record, "kept: ASK 依瑞丝"))
  assert.ok(has(record, "REVIEW 依瑞丝"))
  const n1 = nodeOf(first)
  assert.equal(n1.turn.theaters.kept, "K")
  assert.equal(n1.turn.theaters.gone, "GONE")
  assert.equal(n1.turn.input.text, "依瑞丝 typed")
  assert.deepEqual(
    n1.delivered.map((d) => d.text),
    ["LORE 依瑞丝.\n\nDEEP 依瑞丝.", "SECTION 依瑞丝.", "ENTRY 贝克兰德."],
  )
  // History: the literal holes in a past line and a past reply go back as they are
  picks.push(["held"])
  const second = await collect(S.perform({ kind: "advance", parent: n1.id, input: { text: "again" } }))
  const history = doc(second, "narrate")
  assert.ok(has(history, "依瑞丝 typed"))
  assert.ok(has(history, "said {{char}}"))
  assert.ok(has(history, "HELD 玩家给的."))
  const n2 = nodeOf(second)
  // On-demand theater receives unresolved names literally.
  assert.ok(
    has(
      doc(
        await collect(S.perform({ kind: "runStage", node: n2.id, stage: "theater", product: ProductId.make("gone") })),
        "record",
      ),
      "TOWN-NO {{missing}}",
    ),
  )
  const asked = await collect(
    S.perform({ kind: "runStage", node: n2.id, stage: "theater", product: ProductId.make("blk") }),
  )
  assert.ok(has(doc(asked, "record"), "blk: BLOCK 依瑞丝"))
  assert.equal(nodeOf(asked).turn.theaters.blk, "DEMANDED")
  // Replay: the name that filled a told entry taken away, the old node keeps what it was told and nothing throws; the
  // card's own text now has an open hole, and the next turn still runs.
  rows = { ...player, local }
  assert.deepEqual(
    S.node(n2.id).delivered.map((d) => d.text),
    ["HELD 玩家给的."],
  )
  assert.ok(S.snapshot().nodes.length >= 3)
  assert.ok(nodeOf(await collect(S.perform({ kind: "advance", parent: n2.id, input: { text: "on" } }))))
  rows = player
  const third = await collect(S.perform({ kind: "advance", parent: n2.id, input: { text: "on" } }))
  assert.ok(has(doc(third, "narrate"), "HELD 玩家给的."))
  // Stored input is a snapshot. Editing or adding a note expands only newly authored material.
  {
    const s = session()
    rows = { ...player, persona: { name: "甲", text: "" } }
    const opening = nodeOf(await collect(s.perform({ kind: "greet", note: "开始 {{user}}" })))
    assert.equal(opening.turn.input.note, "开始 甲")
    const first = nodeOf(
      await collect(
        s.perform({
          kind: "advance",
          parent: opening.id,
          input: { text: "{{user}} {{later}}", note: "附言 {{user}}" },
        }),
      ),
    )
    rows = { ...player, persona: { name: "乙", text: "" }, local: { ...local, names: { later: "新词" } } }
    assert.deepEqual(nodeOf(await collect(s.perform({ kind: "swipe", node: first.id }))).turn.input, {
      text: "甲 {{later}}",
      note: "附言 甲",
    })
    assert.deepEqual(
      nodeOf(await collect(s.perform({ kind: "reword", node: first.id, note: "改为 {{user}}" }))).turn.input,
      {
        text: "甲 {{later}}",
        note: "附言 甲\n改为 乙",
      },
    )
    assert.deepEqual(
      nodeOf(await collect(s.perform({ kind: "edit", node: first.id, input: { text: "{{user}}", note: "{{later}}" } })))
        .turn.input,
      { text: "乙", note: "新词" },
    )
    assert.equal(s.node(first.id).turn.input.text, "甲 {{later}}")
    rows = player
  }
  // ───────── The card's own open hole goes out as written: nothing of the card's is dropped or refused (#170) ─────────
  {
    const at = (c: Partial<Card>, r: Rows = plain) =>
      makeSession({ card: { ...chat, greetings: [{ text: "G" }], ...c }, rows: () => r, model: () => scripted })
    const always = { unlock: { all: [] }, offer: { any: [] }, activation: "always" as const }
    for (const [c, phase, seen] of [
      [{ lore: [{ activation: "always" as const, id: "style", text: "F {{missing}}" }] }, "narrate", "F {{missing}}"],
      [{ fiction: [{ id: "f", text: "F {{missing}}" }] }, "narrate", "F {{missing}}"],
      [{ lore: [{ id: "l", layers: ["L {{missing}}."], ...always }] }, "narrate", "L {{missing}}."],
      [{ lore: [{ id: "l", layers: ["L."], sections: [{ id: "s", text: "S {{missing}}." }], ...always }] }, "", ""],
    ] as [Partial<Card>, string, string][]) {
      const C = at(c)
      assert.ok(laid(C, C.greetings[0]).node, JSON.stringify(c))
      const es = await collect(C.perform({ kind: "advance", parent: null, input: { text: "hi" } }))
      assert.ok(nodeOf(es), JSON.stringify(c))
      if (seen) assert.ok(has(doc(es, phase), seen), seen)
    }
    // a card's theater with an open hole is asked with the literal, on demand too
    const Q = at({
      theaters: [
        {
          id: ProductId.make("q"),
          text: "Q {{missing}}",
          on: false,
        },
      ],
    })
    const qn = nodeOf(await collect(Q.perform({ kind: "advance", parent: null, input: { text: "hi" } })))
    assert.ok(
      has(
        doc(
          await collect(Q.perform({ kind: "runStage", node: qn.id, stage: "theater", product: ProductId.make("q") })),
          "record",
        ),
        "q: Q {{missing}}",
      ),
    )

    // `{{user}}` has no fallback: no persona, no name, the static opening commits with the literal and the lists name it
    const hello = { greetings: [{ text: "早安，{{user}}" }] }
    const bare = at(hello)
    assert.deepEqual([bare.layer.holes, bare.layer.names.user], [["user"], undefined])
    assert.deepEqual(nodeOf(await collect(bare.perform({ kind: "greet" }))).turn.reply, [
      { type: "text", text: "早安，{{user}}" },
    ])
    // only the effective persona can supply this name
    const worn = at(hello, { ...plain, persona: { name: "林默", text: "P" } })
    assert.deepEqual(laid(worn, worn.greetings[0]).node!.turn.reply, [{ type: "text", text: "早安，林默" }])
    const local = at(hello, { ...plain, local: { id: "local", name: "local", card: chat.id, names: { user: "阿青" } } })
    assert.deepEqual(laid(local, local.greetings[0]).node!.turn.reply, [{ type: "text", text: "早安，{{user}}" }])

    // A nameless ensemble card keeps the pack's unresolved character name.
    const yandao = await loadCard("yandao")
    const kit: Layer = { id: PackId.make("k"), name: "K", entries: [{ id: "e", text: "{{char}} 的往事。" }] }
    const Y = makeSession({
      card: yandao,
      rows: () => ({
        ...plain,
        pack: {
          ...kit,
          theaters: [
            {
              id: ProductId.make("aside"),
              text: "{{char}} 的旁白",
              on: true,
            },
          ],
        },
      }),
      model: () => scripted,
    })
    assert.deepEqual([Y.layer.holes, Y.layer.entries[0].text], [["char"], "{{char}} 的往事。"])
    assert.equal(Y.layer.theaters.find((p) => p.id === "aside")!.text, "{{char}} 的旁白")
    const ran = await collect(Y.perform({ kind: "greet", note: "开始" }))
    assert.ok(nodeOf(ran))
    assert.ok(!doc(ran, "narrate").some((m) => m.includes("{{char}}")))
  }
})

const picks: string[][] = []

const canned = {
  blk: "DEMANDED",
  gone: "GONE",
  q: "Q",
  notes: "N",
  kept: "K",
  options: ["A", "B", "C", "D"],
  people: [],
  scene: { place: "P", present: [] },
}

const prose = { text: "said {{char}}" }

const collect = (s: Stream.Stream<Event, unknown>) =>
  Effect.runPromise(Stream.runCollect(s)).then((c) => [...c] as Event[])

const texts = (msgs: readonly Message[] | undefined) =>
  (msgs ?? []).map((m) =>
    typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join(""),
  )

const doc = (es: readonly Event[], phase: string) =>
  es.flatMap((e) => (e.kind === "call" && e.phase === phase ? texts(e.msgs) : []))

const nodeOf = (es: readonly Event[]) => es.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!

const has = (d: readonly string[], s: string) => d.some((m) => m.includes(s))

test("What a client reads: the holes nothing fills, derived from the text", () => {
  const view = (c: Card, r: Rows = {}) => resolve(c, r).holes
  const shelf: Card = {
    ...chat,

    fiction: [{ id: "f", text: "{{b}}" }],
    greetings: [{ text: "{{c}}" }],
    lore: [
      { id: "l", layers: ["{{d}}", "{{e}}"], unlock: { all: [] }, offer: { any: [] } },
      { activation: "always" as const, id: "style", text: "{{a}} {{user}}" },
      { activation: "always" as const, id: "voice", text: "{{off}}", enabled: false },
    ],
    theaters: [{ id: ProductId.make("q"), text: "{{f}}", on: false }], // off is still demandable
  }
  const kit: Layer = {
    id: PackId.make("k"),
    name: "K",

    entries: [
      { id: "x", text: "{{h}}" },
      { activation: "always" as const, id: "setting", text: "{{g}}" },
    ],
    theaters: [{ id: ProductId.make("t"), text: "{{i}}" }],
    snippets: [{ id: "quick", name: "s", text: "{{j}}", after: "{{k}}" }],
    names: { h: "H" },
  }
  const on = { id: "local", name: "local", card: chat.id }
  // in order of appearance, `user` a hole like any other, the disabled fragment and the pack's own name out
  const mounted = { pack: kit, local: on }
  assert.deepEqual(view(shelf, mounted), ["b", "c", "d", "e", "a", "user", "f", "g", "i", "j", "k"])
  // a player's name fills it; a slot the player's fragment overrides does not go out, so its hole is not one
  const mine = { ...on, entries: [{ activation: "always" as const, id: "style", text: "plain" }], names: { b: "B" } }
  assert.deepEqual(view(shelf, { local: mine }), ["c", "d", "e", "a", "user", "f"])
  // guard lines
  assert.deepEqual(view({ ...chat, guard: ["{{m}}"] }), ["m"])
  // the persona's own text is scanned; its name fills `user`
  assert.deepEqual(view({ ...chat, fiction: [], theaters: [] }, { persona: { name: "N", text: "{{z}} {{user}}" } }), [
    "z",
  ])
})
