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
import { defaultAnswer, readStage } from "../support/script.ts"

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
    products: [
      { role: "theater" as const, id: ProductId.make("kept"), text: "ASK {{char}}", shape: { kind: "text" } },
      { role: "theater" as const, id: ProductId.make("blk"), text: "BLOCK {{char}}", shape: { kind: "text" } },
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

    products: [
      { role: "theater", shape: { kind: "text" }, id: ProductId.make("town"), text: "TOWN {{place}}", on: true },
      { role: "theater", shape: { kind: "text" }, id: ProductId.make("gone"), text: "TOWN-NO {{missing}}", on: true },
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
      return refs.length
        ? {
            text: "",
            toolCalls: [
              {
                name: "read_context",
                input: { refs: refs.map((id) => `${id.includes("/") ? "pack" : "card"}:${id}`) },
              },
            ],
          }
        : { text: "Done" }
    }
    if (doc.phase === "narrate") return prose
    return defaultAnswer(doc, canned)
  })
  const session = () =>
    makeSession({
      card,
      rows: () => rows,
      model: () => ({ ...scripted, hat: "h" }),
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
  const root = S.greet(card.greetings[0]).node!
  assert.deepEqual(root.turn.reply, [{ type: "text", text: "G 依瑞丝" }])
  const open = session().greet({ text: "G {{char}} {{missing}}" }).node!
  assert.deepEqual(open.turn.reply, [{ type: "text", text: "G 依瑞丝 {{missing}}" }])
  picks.push(["li", "li#s", "pk/x"])
  const first = await collect(S.act(root.id, { text: "{{char}} typed" }))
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
  assert.equal(n1.turn.products.kept, "K")
  assert.equal(n1.turn.products.gone, "GONE")
  assert.equal(n1.turn.input.text, "依瑞丝 typed")
  assert.deepEqual(
    n1.delivered.map((d) => d.text),
    ["LORE 依瑞丝.\n\nDEEP 依瑞丝.", "SECTION 依瑞丝.", "ENTRY 贝克兰德."],
  )
  // History: the literal holes in a past line and a past reply go back as they are
  picks.push(["held"])
  const second = await collect(S.act(n1.id, { text: "again" }))
  const history = doc(second, "narrate")
  assert.ok(has(history, "依瑞丝 typed"))
  assert.ok(has(history, "said {{char}}"))
  assert.ok(has(history, "HELD 玩家给的."))
  const n2 = nodeOf(second)
  // On-demand theater receives unresolved names literally.
  assert.ok(
    has(
      doc(
        await collect(S.runStage({ kind: "runStage", node: n2.id, stage: "theater", product: ProductId.make("gone") })),
        "record",
      ),
      "TOWN-NO {{missing}}",
    ),
  )
  const asked = await collect(
    S.runStage({ kind: "runStage", node: n2.id, stage: "theater", product: ProductId.make("blk") }),
  )
  assert.ok(has(doc(asked, "record"), "blk: BLOCK 依瑞丝"))
  assert.equal(nodeOf(asked).turn.products.blk, "DEMANDED")
  // Replay: the name that filled a told entry taken away, the old node keeps what it was told and nothing throws; the
  // card's own text now has an open hole, and the next turn still runs.
  rows = { ...player, local }
  assert.deepEqual(
    S.node(n2.id).delivered.map((d) => d.text),
    ["HELD 玩家给的."],
  )
  assert.ok(S.snapshot().nodes.length >= 3)
  assert.ok(nodeOf(await collect(S.act(n2.id, { text: "on" }))))
  rows = player
  const third = await collect(S.act(n2.id, { text: "on" }))
  assert.ok(has(doc(third, "narrate"), "HELD 玩家给的."))
  // Stored input is a snapshot. Editing or adding a note expands only newly authored material.
  {
    const s = session()
    rows = { ...player, persona: { name: "甲", text: "" } }
    const opening = nodeOf(await collect(s.begin({ note: "开始 {{user}}" })))
    assert.equal(opening.turn.input.note, "开始 甲")
    const first = nodeOf(await collect(s.act(opening.id, { text: "{{user}} {{later}}", note: "附言 {{user}}" })))
    rows = { ...player, persona: { name: "乙", text: "" }, local: { ...local, names: { later: "新词" } } }
    assert.deepEqual(nodeOf(await collect(s.swipe(first.id))).turn.input, { text: "甲 {{later}}", note: "附言 甲" })
    assert.deepEqual(nodeOf(await collect(s.reword(first.id, "改为 {{user}}"))).turn.input, {
      text: "甲 {{later}}",
      note: "附言 甲\n改为 乙",
    })
    assert.deepEqual(
      nodeOf(await collect(s.edit(first.id, { input: { text: "{{user}}", note: "{{later}}" } }))).turn.input,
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
      [{ guard: ["别替 {{user}} 说话"] }, "check", "<rules>\n别替 {{user}} 说话"], // the guard line kept, the literal in it
      [
        {
          rules: {
            ...chat.rules,
            readouts: [{ id: "r", text: "R {{missing}}", options: [{ id: "a", text: "{{missing}}", do: [] }] }],
          },
        },
        "record",
        "r: R {{missing}} [a: {{missing}}]",
      ],
      [{ lore: [{ id: "l", layers: ["L {{missing}}."], ...always }] }, "narrate", "L {{missing}}."],
      [{ lore: [{ id: "l", layers: ["L."], sections: [{ id: "s", text: "S {{missing}}." }], ...always }] }, "", ""],
    ] as [Partial<Card>, string, string][]) {
      const C = at(c)
      assert.ok(C.greet(C.greetings[0]).node, JSON.stringify(c))
      const es = await collect(C.act(null, { text: "hi" }))
      assert.ok(nodeOf(es), JSON.stringify(c))
      if (seen) assert.ok(has(doc(es, phase), seen), seen)
    }
    // a card's product with an open hole is asked with the literal, on demand too
    const Q = at({
      products: [
        {
          role: "theater" as const,
          id: ProductId.make("q"),
          text: "Q {{missing}}",
          shape: { kind: "text" as const },
          on: false,
        },
      ],
    })
    const qn = nodeOf(await collect(Q.act(null, { text: "hi" })))
    assert.ok(
      has(
        doc(
          await collect(Q.runStage({ kind: "runStage", node: qn.id, stage: "theater", product: ProductId.make("q") })),
          "record",
        ),
        "q: Q {{missing}}",
      ),
    )

    // `{{user}}` has no fallback: no persona, no name, the static opening commits with the literal and the lists name it
    const hello = { greetings: [{ text: "早安，{{user}}" }] }
    const bare = at(hello)
    assert.deepEqual([bare.layer.holes, bare.layer.names.user], [["user"], undefined])
    assert.deepEqual(nodeOf(await collect(bare.begin({}))).turn.reply, [{ type: "text", text: "早安，{{user}}" }])
    // only the effective persona can supply this name
    const worn = at(hello, { ...plain, persona: { name: "林默", text: "P" } })
    assert.deepEqual(worn.greet(worn.greetings[0]).node!.turn.reply, [{ type: "text", text: "早安，林默" }])
    const local = at(hello, { ...plain, local: { id: "local", name: "local", card: chat.id, names: { user: "阿青" } } })
    assert.deepEqual(local.greet(local.greetings[0]).node!.turn.reply, [{ type: "text", text: "早安，{{user}}" }])

    // A nameless ensemble card keeps the pack's unresolved character name.
    const yandao = await loadCard("yandao")
    const kit: Layer = { id: PackId.make("k"), name: "K", entries: [{ id: "e", text: "{{char}} 的往事。" }] }
    const Y = makeSession({
      card: yandao,
      rows: () => ({
        ...plain,
        pack: {
          ...kit,
          products: [
            {
              id: ProductId.make("aside"),
              role: "theater",
              shape: { kind: "text" },
              text: "{{char}} 的旁白",
              on: true,
            },
          ],
        },
      }),
      model: () => scripted,
    })
    assert.deepEqual([Y.layer.holes, Y.layer.entries[0].text], [["char"], "{{char}} 的往事。"])
    assert.equal(Y.layer.products.find((p) => p.id === "aside")!.text, "{{char}} 的旁白")
    const ran = await collect(Y.begin({ note: "开始" }))
    assert.ok(nodeOf(ran))
    assert.ok(!doc(ran, "narrate").some((m) => m.includes("{{char}}")))
  }
  // Guard lines, per line: expanded for check and its enum; none, no check at all.
  {
    const violating = fake((o) => {
      const d = readStage(o)
      if (d.phase === "check") return { text: JSON.stringify({ violated: d.rules.slice(0, 1) }) }
      return d.phase === "narrate" ? prose : defaultAnswer(d, canned)
    })
    const guarded: Card = { ...card, lore: [], guard: ["RULE {{char}}"] }
    const G = makeSession({ card: guarded, rows: () => plain, model: () => violating })
    const es = await collect(G.act(null, { text: "hi" }))
    assert.ok(has(doc(es, "check"), "<rules>\nRULE 依瑞丝"))
    assert.deepEqual(nodeOf(es).turn.violated, ["RULE 依瑞丝"])
    const none = makeSession({
      card: { ...guarded, guard: [] },
      rows: () => plain,
      model: () => violating,
    })
    assert.equal(doc(await collect(none.act(null, { text: "hi" })), "check").length, 0)
  }
  // Readouts: the question and its options expanded.
  {
    const opt = (text: string) => [{ id: "a", text, do: [] }]
    const R = makeSession({
      card: {
        ...chat,
        names: { char: "依瑞丝" },
        rules: { ...chat.rules, readouts: [{ id: "r", text: "READ {{char}}", options: opt("OPT {{char}}") }] },
      },
      rows: () => plain,
      model: () => scripted,
    })
    const es = await collect(R.act(null, { text: "hi" }))
    assert.ok(has(doc(es, "record"), "r: READ 依瑞丝 [a: OPT 依瑞丝]"))
    assert.deepEqual(nodeOf(es).turn.answers, { r: "a" })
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
    products: [
      { role: "theater" as const, id: ProductId.make("q"), text: "{{f}}", shape: { kind: "text" }, on: false },
    ], // off is still demandable
  }
  const kit: Layer = {
    id: PackId.make("k"),
    name: "K",

    entries: [
      { id: "x", text: "{{h}}" },
      { activation: "always" as const, id: "setting", text: "{{g}}" },
    ],
    products: [{ role: "theater", shape: { kind: "text" }, id: ProductId.make("t"), text: "{{i}}" }],
    snippets: [{ id: "quick", name: "s", text: "{{j}}", after: "{{k}}" }],
    names: { h: "H" },
  }
  const on = { id: "local", name: "local", card: chat.id }
  // in order of appearance, `user` a hole like any other, the disabled fragment and the pack's own name out
  const mounted = { pack: kit, local: on }
  assert.deepEqual(view(shelf, mounted), ["b", "c", "d", "e", "a", "user", "g", "f", "i", "j", "k"])
  // a player's name fills it; a slot the player's fragment overrides does not go out, so its hole is not one
  const mine = { ...on, entries: [{ activation: "always" as const, id: "style", text: "plain" }], names: { b: "B" } }
  assert.deepEqual(view(shelf, { local: mine }), ["c", "d", "e", "a", "user", "f"])
  // guard lines and readouts
  assert.deepEqual(
    view({
      ...chat,
      guard: ["{{m}}"],
      rules: { ...chat.rules, readouts: [{ id: "r", text: "{{n}}", options: [{ id: "a", text: "{{o}}", do: [] }] }] },
    }),
    ["m", "n", "o"],
  )
  // the persona's own text is scanned; its name fills `user`
  assert.deepEqual(view({ ...chat, fiction: [], products: [] }, { persona: { name: "N", text: "{{z}} {{user}}" } }), [
    "z",
  ])
})
