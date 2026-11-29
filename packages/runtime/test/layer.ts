// The player layer through its interface: the authored order, the effective switches, the persona last, the locks landing in `dropped` with the
// session still opening, the entries' prefix, the holes' treatments, `on` and `from`, the default pack below the card.
// Then a session over a scripted model: what a row does to the documents, per request. The migration of the old player
// row is the server's test/data.ts, the routes its test/serve.ts.
import { fake, type Message } from "@effect-tavern/provider"
import { Effect, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import type { Card } from "../src/card.ts"
import {
  Hat,
  hatEntryActive,
  hatHasToolHandshake,
  hatToolName,
  hatToolProblem,
  hatWraps,
  normalizeHatDelivery,
} from "../src/fragment.ts"
import { prose as proseOf } from "../src/journal.ts"
import {
  DEFAULT_SWITCH_SENTENCES,
  standaloneProducts,
  checkBackground,
  decodeLayer,
  decodeLocal,
  locked,
  resolve,
  resolveWithTrace,
  shown,
  type Layer,
  type Local,
  type Rows,
} from "../src/layer.ts"
import { kindOf, type ProductPatch } from "../src/product.ts"
import { cardView, makeSession, type Event } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { worldBlock } from "../src/request.ts"
import { chat, loadCard } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const collect = (s: Stream.Stream<Event, unknown>) =>
  Effect.runPromise(Stream.runCollect(s)).then((c) => [...c] as Event[])
const nodeOf = (es: readonly Event[]) => es.flatMap((e) => (e.kind === "change" && e.node ? [e.node] : [])).at(-1)!
const row = (id: string, r: Partial<Layer> = {}): Layer => ({ id, name: id, ...r })
const stockProducts: readonly ProductPatch[] = [
  {
    id: "options",
    label: "行动选项",
    role: "theater",
    surface: "composer",
    shape: { kind: "list", max: 4 },
    on: true,
    text: "Four inputs that could come next.",
  },
  {
    id: "notes",
    label: "事件摘要",
    role: "chronicle",
    shape: { kind: "text" },
    fold: "append",
    feed: true,
    on: false,
    text: "Record what <scene> settled.",
  },
  {
    id: "inner",
    label: "人物心声",
    role: "theater",
    surface: "theater",
    shape: { kind: "text" },
    on: false,
    text: "What the character thought.",
  },
]
function here(r: Partial<Local> = {}): Local {
  return { id: "local", name: "local", card: chat.id, ...r }
}

{
  // nothing to draw on an empty layer: no product, no quick input, no fragment of the harness's own
  const R = resolve(chat, {})
  assert.deepEqual([R.dropped, R.holes, R.names], [[], [], {}])
  assert.deepEqual([R.switches.value, R.switches.active], [{}, {}])
  assert.deepEqual([R.products.filter((p) => p.from !== "card"), R.snippets, R.format, R.tail], [[], [], [], []])
}

// ───────── The author order: the later wins by id, for every kind ─────────
const card: Card = {
  ...chat,
  lore: [{ activation: "always" as const, id: "style", text: "CARD" }],
  fiction: [],
  names: { user: "C", a: "C", b: "C", c: "C", d: "C" },
  lexicon: [{ pattern: "p", hint: "CARD" }],
}
const packA = row("A", {
  entries: [
    { activation: "always" as const, id: "style", text: "A" },
    { activation: "always" as const, id: "voice", text: "VOICE-A" },
  ],
  names: { b: "A", c: "A", d: "A" },
  snippets: [{ name: "q", text: "A" }],
  format: [{ label: "k", text: "A" }],
  lexicon: [{ pattern: "p", hint: "A" }],
})
const packB = row("B", {
  entries: [{ activation: "always" as const, id: "style", text: "B" }],
  names: { c: "B", d: "B" },
  snippets: [{ name: "q", text: "B" }],
  format: [{ label: "k", text: "B" }],
})
const overlay = row("base", {
  entries: [
    { activation: "always" as const, id: "style", text: "OVER" },
    { activation: "always" as const, id: "own", text: "OWN" },
  ],
  names: { a: "OVER", b: "OVER", c: "OVER", d: "OVER", e: "OVER" },
  snippets: [
    { name: "q", text: "OVER" },
    { name: "only", text: "ONLY" },
  ],
  format: [{ label: "k", text: "OVER" }],
  lexicon: [{ pattern: "p", hint: "OVER" }],
})
const packs = [packB, packA]
{
  const mounted = { defaultPack: overlay, packs, local: here({ mounts: ["A", "gone", "B", "A"] }) }
  assert.deepEqual(
    resolve(card, mounted).standing.map((e) => e.text),
    ["OVER", "OWN", "CARD", "A", "VOICE-A", "B"],
  )
  // the other kinds the same
  const R = resolve(card, {
    ...mounted,
    local: here({
      mounts: ["A", "B"],
      names: { d: "L" },
    }),
  })
  assert.ok(R.dropped.some((d) => d.kind === "name" && d.id === "user" && d.from === "card"))
  assert.deepEqual(R.names, { a: "C", b: "A", c: "B", d: "L", e: "OVER" }) // the default pack under the card
  // a menu by name: the highest rank's copy, the highest first, the default pack's last
  assert.deepEqual(
    R.snippets.slice(0, 2).map((s) => [s.name, s.text, s.from]),
    [
      ["q", "B", "B"],
      ["only", "ONLY", "base"],
    ],
  )
  assert.equal(R.snippets.at(-1)!.from, "base")
  assert.deepEqual(
    R.format.slice(0, 1).map((f) => [f.text, f.from]),
    [["B", "B"]],
  )
  // lexicon is keyed by pattern like snippets by name: higher rank wins whole, carrying hint/max/enabled
  assert.deepEqual(
    R.lexicon.map((e) => [e.pattern, e.hint, e.from]),
    [["p", "A", "A"]],
  )
  // distinct patterns across ranks stand highest first; same pattern overrides hint, max, and enabled whole
  const lexMerged = resolve(
    {
      ...card,
      lexicon: [
        { pattern: "p", hint: "CARD", max: 2 },
        { pattern: "card-only", hint: "C" },
        { pattern: "off-me", hint: "BAN" },
      ],
    },
    {
      defaultPack: row("base", {
        lexicon: [
          { pattern: "p", hint: "OVER", max: 5 },
          { pattern: "over-only", hint: "O", max: 4 },
        ],
      }),
      packs: [
        row("A", {
          lexicon: [
            { pattern: "p", hint: "A", max: 3 },
            { pattern: "off-by-pack", hint: "A-OFF", enabled: false },
          ],
        }),
        row("B", {
          lexicon: [
            { pattern: "off-me", enabled: false },
            { pattern: "p", hint: "B" }, // replaces A's max: 3 with zero tolerance
            { pattern: "off-by-pack", hint: "RE-ON" }, // re-enables A's disabled pattern
          ],
        }),
      ],
      local: here({
        mounts: ["A", "B"],
      }),
    },
  )
  assert.deepEqual(lexMerged.lexicon, [
    { pattern: "off-me", enabled: false, from: "B" },
    { pattern: "p", hint: "B", from: "B" },
    { pattern: "off-by-pack", hint: "RE-ON", from: "B" },
    { pattern: "card-only", hint: "C", from: "card" },
    { pattern: "over-only", hint: "O", max: 4, from: "base" },
  ])
  // card beats harness overlay on shared pattern; decodeLayer/decodeLocal validate max & enabled
  const cardOverOverlay = resolve(
    { ...card, lexicon: [{ pattern: "p", hint: "CARD" }] },
    { defaultPack: row("base", { lexicon: [{ pattern: "p", hint: "OVER", max: 5, enabled: false }] }) },
  )
  assert.deepEqual(cardOverOverlay.lexicon, [{ pattern: "p", hint: "CARD", from: "card" }])
  assert.deepEqual(
    decodeLayer({ id: "d", name: "D", lexicon: [{ pattern: "像", hint: "h", max: 3, enabled: false }] }).lexicon,
    [{ pattern: "像", hint: "h", max: 3, enabled: false }],
  )
  assert.deepEqual(decodeLocal({ id: "l", name: "L", card: "c", lexicon: [{ pattern: "指节*白", enabled: false }] }), {
    id: "l",
    name: "L",
    card: "c",
  })
  assert.throws(() => decodeLayer({ id: "d", name: "D", lexicon: [{ pattern: "像", max: -1 }] }))
}

// Switch choices and authored sentences resolve independently in rank order.
{
  const second = row("base", { switches: { pov: "second" }, switchSentences: { "pov.first": "I am {{char}}." } })
  const R = resolveWithTrace(card, {
    defaultPack: second,
    local: here({ names: { char: "Alex" }, switches: { pov: "first", echo: false } }),
  })
  assert.equal(R.resolved.switches.effectivePovLine, "I am Alex.")
  assert.equal(R.sources.frame[0].from, "base")
  assert.equal(R.sources.frame[0].path, "switchSentences.pov.first")
  assert.equal(R.resolved.switches.active.echo?.from, "harness")
  const bare = { id: "p", name: "P" }
  assert.deepEqual(decodeLayer({ ...bare, switches: {}, switchSentences: { "pov.first": "  " } }), bare)
  const disabled = { echo: false, polish: false }
  assert.deepEqual(decodeLayer({ ...bare, switches: disabled }), { ...bare, switches: disabled })
  const free = { ...card, pov: "none" as const, persona: { text: "Default identity" } }
  assert.equal(resolve(free, { defaultPack: second }).switches.value.pov, "none")
  assert.equal(resolve(free, { local: here({ switches: { pov: "first" } }) }).switches.value.pov, "first")
  assert.equal(
    resolve(free, { persona: { name: "Player", text: "Inherited", yields: true } }).frame.some((f) => f.persona),
    false,
  )
  assert.equal(
    resolve(free, { persona: { name: "Player", text: "Selected" } }).frame.find((f) => f.persona)?.text,
    undefined,
  )
}
// Player entries cannot carry story gates, including through a caller that supplies already typed rows.
{
  const f = { id: "x", text: "T", unlock: { all: [] }, layers: ["hidden"], offer: { all: [] } }
  assert.deepEqual(decodeLayer({ id: "d", name: "D", entries: [f] }).entries, [{ id: "x", text: "T" }])
  assert.deepEqual(resolve(chat, { defaultPack: row("base", { entries: [f] }) }).entries[0], {
    id: "base/x",
    text: "T",
    from: "base",
  })
  // names at the boundary, and in resolve
  for (const bad of ["两\n行", "两\r行", "含 {{x}} 洞", "{{"])
    assert.throws(() => decodeLayer({ id: "d", name: "D", names: { k: bad } }))
  const named = resolve(chat, { defaultPack: row("base", { names: { k: "两\n行", ok: "好" } }) })
  assert.deepEqual(named.names, { ok: "好" })
  assert.deepEqual(
    named.dropped.map((d) => [d.from, d.kind, d.id]),
    [["base", "name", "k"]],
  )

  const stock = stockProducts
  const pk = row("base", { products: stock })
  // A local toggle carries no authored fields, even if an older caller supplies them.
  const P = (r: Rows, id: string) => resolve(chat, r).products.find((p) => p.id === id)
  for (const id of ["notes", "options", "inner"]) {
    const was = P({ defaultPack: pk }, id)!
    const got = P(
      {
        defaultPack: pk,
        local: here({
          products: [{ id, label: "X", text: "NEW", on: true, fold: "latest", feed: false } as never],
        }),
      },
      id,
    )!
    assert.deepEqual(
      [got.label, got.text, got.on, got.from, got.role, got.shape, got.fold, got.feed, got.surface],
      [was.label, was.text, true, "base", was.role, was.shape, was.fold, was.feed, was.surface],
    )
  }
  // Over a player-declared product (defaultPack), a mounted pack's valid whole declaration replaces its structure
  // (e.g. a cloned starter pack re-typing `options` from composer to an on-demand theater).
  const cloned = row("clone", {
    products: [
      {
        id: "options",
        label: "小剧场选项",
        role: "theater",
        shape: { kind: "text" },
        trigger: "demand",
        on: true,
        text: "Write a short aside.",
      },
    ],
  })
  const replaced = resolve(chat, { defaultPack: pk, packs: [cloned], local: here({ mounts: ["clone"] }) })
  assert.deepEqual(replaced.dropped, [])
  const opt = replaced.products.find((p) => p.id === "options")!
  assert.deepEqual(
    [opt.role, opt.surface, opt.shape, opt.trigger, opt.from],
    ["theater", undefined, { kind: "text" }, "demand", "clone"],
  )
  // no text keeps the question and its author; the later rank's `on` and `trigger` win over the pack's
  const onOff = resolve(chat, {
    defaultPack: row("base", { products: [...stock, { id: "inner", on: false, trigger: "demand" }] }),
    packs: [row("p", { products: [{ id: "inner", on: true, trigger: "turn", label: "P" }] })],
    local: here({ mounts: ["p"], products: [{ id: "inner", on: false }] }),
  }).products.find((p) => p.id === "inner")!
  assert.deepEqual(
    [onOff.on, onOff.trigger, onOff.label, onOff.from, onOff.text],
    [false, "turn", "P", "base", P({ defaultPack: pk }, "inner")!.text],
  )
  // Toggling a card product preserves its authorship and visible wording.
  const cardsOwn = {
    ...chat,
    products: [{ role: "world" as const, id: "scene", text: "CARD-Q", shape: { kind: "text" as const } }],
  }
  const toggledCard = shown(
    resolve(cardsOwn, { local: here({ products: [{ id: "scene", on: false }] }) }),
  ).products.find((p) => p.id === "scene")!
  assert.deepEqual([toggledCard.from, toggledCard.on, "text" in toggledCard], ["card", false, true])
  // An explicit pick and a mounted declaration cannot replace a card-owned world product.
  const people = {
    role: "world" as const,
    id: "people",
    text: "Who.",
    shape: { kind: "table" as const, columns: [{ key: "name", type: "text" as const }] },
    feed: true,
    when: { path: "n", op: "gt" as const, value: 0 },
  }
  const tabled = { ...chat, products: [people] }
  const onTable = resolve(tabled, {
    packs: [row("p", { products: [{ id: "people", text: "MINE", role: "theater", shape: { kind: "text" } }] })],
    local: here({
      mounts: ["p"],
      products: [{ id: "people", fromPack: "p", on: false }],
    }),
  }).products.at(-1)!
  assert.deepEqual(
    [onTable.text, onTable.role, onTable.shape, onTable.fold, onTable.when, onTable.from],
    ["Who.", "world", people.shape, undefined, people.when, "card"],
  )
  // the default pack's whole product with `on: false` (e.g. starter `notes`) must NOT turn off a card's own whole
  // product of the same id that omits `on`; a toggle-only patch in defaultPack still holds where the card is silent
  const cardWholeOverStarter = resolve(
    {
      ...chat,
      products: [
        { id: "notes", role: "chronicle", shape: { kind: "text" }, text: "CARD-NOTES", fold: "append", feed: true },
      ],
    },
    { defaultPack: pk },
  ).products.find((p) => p.id === "notes")!
  assert.deepEqual(
    [cardWholeOverStarter.on, cardWholeOverStarter.text, cardWholeOverStarter.from],
    [true, "CARD-NOTES", "card"],
  )
  const toggleUnder = resolve(tabled, {
    defaultPack: row("base", { products: [{ id: "people", on: false }] }),
  }).products.at(-1)!
  assert.deepEqual(
    [toggleUnder.label, toggleUnder.on, toggleUnder.text, toggleUnder.role, toggleUnder.shape, toggleUnder.from],
    [undefined, false, "Who.", "world", people.shape, "card"],
  )
  // an entry id holding `/` would alias another row's entry: dropped, the sibling indexed
  const slashed = resolve(chat, {
    defaultPack: row("base", {
      entries: [
        { id: "a/b", text: "X" },
        { id: "c", text: "Y" },
      ],
    }),
  })
  assert.deepEqual(
    [slashed.entries.map((e) => e.id), slashed.dropped],
    [["base/c"], [{ from: "base", kind: "entry", id: "a/b", why: "an entry id has no /" }]],
  )
  // A new id: theater, text, on by default, its Cond stripped. Without text it is dropped, into the ledger.
  const town = P(
    {
      packs: [row("p", { products: [{ id: "town", label: "T", text: "gossip" }] })],
      local: here({ products: [{ id: "town", fromPack: "p", on: true }] }),
    },
    "town",
  )!
  assert.deepEqual(town, {
    role: "theater" as const,
    id: "town",
    label: "T",
    text: "gossip",
    shape: { kind: "text" },
    on: true,
    from: "p",
    inheritedFrom: null,
  })
  assert.equal(kindOf(town), "theater")
  const blank = resolve(chat, {
    packs: [row("p", { products: [{ id: "x", label: "X", on: true }] })],
    local: here({ mounts: ["p"] }),
  })
  assert.equal(
    blank.products.some((p) => p.id === "x"),
    false,
  )
  assert.deepEqual(blank.dropped, [{ from: "p", kind: "product", id: "x", why: "a new product needs text" }])
  // A new id declared whole: a chronicle list a pack keeps, folded and fed back, recorded per turn
  const diary = {
    id: "diary",
    role: "chronicle" as const,
    shape: { kind: "list" as const, max: 3 },
    fold: "append" as const,
    feed: true,
    label: "D",
    text: "What was promised.",
  }
  assert.deepEqual(P({ packs: [row("p", { products: [diary] })], local: here({ mounts: ["p"] }) }, "diary"), {
    ...diary,
    on: true,
    from: "p",
  })
  // never world state: the role, a table shape, recall and an initial value are stripped at the lock; what is left
  // stands only as a valid new product, else it is refused into the ledger and the omitted list
  assert.deepEqual(
    locked(
      row("p", {
        products: [
          {
            id: "w",
            role: "world",
            text: "W",
            shape: { kind: "table", columns: [] },
            recall: true,
            initial: [],
            when: { all: [] },
            fold: { key: "k" },
          },
        ],
      }),
    ).products,
    [{ id: "w", text: "W" }],
  )
  const worldish = resolveWithTrace(chat, {
    defaultPack: row("base", {
      products: [{ role: "world" as const, id: "w", text: "W", shape: { kind: "list" }, feed: true }],
    }),
  })
  assert.ok(!worldish.resolved.products.some((p) => p.id === "w"))
  assert.deepEqual(worldish.resolved.dropped, [
    { from: "base", kind: "product", id: "w", why: "w: theater cannot feed or recall" },
  ])
  assert.deepEqual(
    worldish.omitted.map((o) => [o.category, o.id, o.reason]),
    [["product", "w", "invalid"]],
  )
  // a composer list is a theater list, never demanded; a player's that is not one is refused, the session opens
  assert.equal(P({ defaultPack: pk }, "options")!.surface, "composer")
  const composerText = resolve(chat, {
    defaultPack: row("p", { products: [{ id: "c", text: "C", surface: "composer" }] }),
  })
  assert.deepEqual(composerText.dropped, [
    { from: "p", kind: "product", id: "c", why: "c: a composer product is a theater list" },
  ])
  const demanded = resolve(chat, {
    defaultPack: pk,
    packs: [row("p", { products: [{ id: "options", trigger: "demand" }] })],
    local: here({ mounts: ["p"] }),
  })
  assert.deepEqual(
    [demanded.products.find((p) => p.id === "options")!.trigger, demanded.dropped.map((d) => d.id)],
    [undefined, ["options"]],
  )
  // a toggle on an id this card does not declare says nothing about this card: ignored, no warning, at any rank
  const toggled = resolve(
    { ...chat, products: [] },
    {
      defaultPack: row("base", { products: [{ id: "people", on: false }] }),
      packs: [row("p", { products: [{ id: "people", on: false }] })],
      local: here({ mounts: ["p"], products: [{ id: "people", on: true }] }),
    },
  )
  assert.deepEqual([toggled.dropped, toggled.products.some((p) => p.id === "people")], [[], false])
  // an earlier row's new id is there for a later row to patch
  assert.equal(
    P(
      {
        defaultPack: row("base", { products: [{ id: "t", text: "a" }] }),
        local: here({ products: [{ id: "t", on: false }] }),
      },
      "t",
    )!.on,
    false,
  )

  // the card's own whole product's error still throws; a player row's goes in the ledger, since it would kill every card
  assert.throws(
    () =>
      resolve(
        {
          ...chat,
          products: [{ role: "chronicle" as const, id: "c", text: "t", shape: { kind: "list" }, surface: "composer" }],
        },
        {},
      ),
    /a composer product is a theater list/,
  )
  const badPack = resolve(chat, { defaultPack: row("base", { products: [{ id: "ghost", label: "G" }] }) })
  assert.equal(
    badPack.products.some((p) => p.id === "ghost"),
    false,
  )
  assert.deepEqual(badPack.dropped, [{ from: "base", kind: "product", id: "ghost", why: "a new product needs text" }])
  // the default pack's new id is a 小剧场 like a pack's; a later row patches it
  assert.equal(
    P(
      {
        defaultPack: row("base", { products: [{ id: "w", text: "W" }] }),
        packs: [row("p", { products: [{ id: "w", text: "P" }] })],
        local: here({ mounts: ["p"] }),
      },
      "w",
    )!.text,
    "P",
  )

  // A card's patch: over the default pack's product it rewords it; over an id no lower rank declares it is skipped,
  // listed and never thrown (a card does not depend on the player's packs); a player's over it again
  const notesOf = (r: Rows, c: Card = chat) => resolve(c, r).products.find((p) => p.id === "notes")
  const cardText = { ...chat, products: [{ id: "notes", text: "CARD-TEXT" }] }
  assert.deepEqual(
    [notesOf({ defaultPack: pk }, cardText)!.text, notesOf({ defaultPack: pk }, cardText)!.from],
    ["CARD-TEXT", "card"],
  )
  assert.equal(notesOf({ defaultPack: pk }, cardText)!.role, "chronicle")
  const alone = resolveWithTrace(cardText, {})
  assert.equal(notesOf({}, cardText), undefined)
  assert.deepEqual(
    alone.omitted.map((o) => [o.category, o.id, o.reason, o.detail, o.source.kind]),
    [["product", "notes", "invalid", "no lower rank declares this product", "card"]],
  )
  assert.equal(
    notesOf(
      {
        defaultPack: pk,
        packs: [row("p", { products: [{ id: "notes", text: "PACK" }] })],
        local: here({ mounts: ["p"] }),
      },
      cardText,
    )!.text,
    "CARD-TEXT",
  )
}

// ───────── Entries: prefixed by their row; one layer ─────────
{
  const R = resolve(chat, {
    defaultPack: row("base", { entries: [{ id: "x", text: "OVER." }] }),
    packs: [row("p", { entries: [{ id: "x", text: "P." }] }), row("q", { entries: [{ id: "x", text: "Q." }] })],
    local: here({ mounts: ["p"] }),
  })
  assert.deepEqual(
    R.entries.map((e) => [e.id, e.text, e.from]),
    [
      ["base/x", "OVER.", "base"],
      ["p/x", "P.", "p"],
    ],
  )
}

// ───────── PackEntry front matter, sections validation, and hole expansion (#245) ─────────
{
  // Invalid entry ids and invalid sections never throw: they land in dropped + omitted, while valid siblings stand.
  const eight = Array.from({ length: 8 }, (_, i) => ({ id: `s${i}`, text: `S${i}` }))
  const nine = Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, text: `S${i}` }))
  const T = resolveWithTrace(chat, {
    packs: [
      row("p", {
        entries: [
          { id: "", text: "Empty id" },
          { id: "has#hash", text: "Hash in entry id" },
          { id: "too-many", text: "Nine sections", sections: nine },
          { id: "empty-sec-id", text: "Body", sections: [{ id: "  ", text: "Sec" }] },
          { id: "hash-sec-id", text: "Body", sections: [{ id: "a#b", text: "Sec" }] },
          {
            id: "dup-sec-id",
            text: "Body",
            sections: [
              { id: "dup", text: "One" },
              { id: "dup", text: "Two" },
            ],
          },
          { id: "empty-sec-text", text: "Body", sections: [{ id: "s1", text: "   " }] },
          {
            id: "private-tail",
            text: "Private",
            at: "tail",
            activation: "always",
            access: { model: false, player: true },
          },
          { id: "ok-eight", title: "Eight Sections", text: "Body", sections: eight },
        ],
      }),
    ],
    local: here({ mounts: ["p"] }),
  })
  assert.deepEqual(
    T.resolved.entries.map((e) => e.id),
    ["p/ok-eight"],
  )
  assert.deepEqual(
    T.resolved.dropped.map((d) => [d.kind, d.id, d.why]),
    [
      ["entry", "", "an entry id is empty"],
      ["entry", "has#hash", "an entry id has no #"],
      ["entry", "too-many", "9 sections (ceiling 8)"],
      ["entry", "empty-sec-id", "a section id is empty"],
      ["entry", "hash-sec-id", "a section id has no #"],
      ["entry", "dup-sec-id", "dup is declared twice"],
      ["entry", "empty-sec-text", "section s1 text is empty"],
      ["entry", "private-tail", "tail requires an unsectioned, model-readable always entry"],
    ],
  )
  assert.equal(T.omitted.filter((o) => o.category === "entry" && o.reason === "invalid").length, 8)

  // Hole expansion across title, summary, text, section.title, section.text:
  // Missing keys in any field remain visible and are indexed in Resolved.holes.
  const unfilledTrace = resolveWithTrace(
    { ...chat, lore: [] },
    {
      packs: [
        row("p", {
          names: { char: "林默" },
          entries: [
            {
              id: "filled",
              title: "{{char}} 的镜头",
              summary: "围绕 {{char}} 展开",
              text: "总纲：{{char}}。",
              sections: [{ id: "s1", title: "{{char}} 特写", text: "细节：{{char}}。" }],
            },
            {
              id: "partial",
              title: "{{h_title}} 标题",
              summary: "{{char}} 与 {{h_sum}}",
              text: "正文 {{h_body}}",
              sections: [{ id: "s1", title: "{{h_stitle}}", text: "{{h_stext}}" }],
            },
          ],
        }),
      ],
      local: here({ mounts: ["p"] }),
    },
  )
  assert.deepEqual(unfilledTrace.resolved.entries, [
    {
      id: "p/filled",
      from: "p",
      title: "林默 的镜头",
      summary: "围绕 林默 展开",
      text: "总纲：林默。",
      sections: [{ id: "s1", title: "林默 特写", text: "细节：林默。" }],
    },
    {
      id: "p/partial",
      from: "p",
      title: "{{h_title}} 标题",
      summary: "林默 与 {{h_sum}}",
      text: "正文 {{h_body}}",
      sections: [{ id: "s1", title: "{{h_stitle}}", text: "{{h_stext}}" }],
    },
  ])
  assert.deepEqual(unfilledTrace.omitted, [])
  assert.deepEqual(unfilledTrace.resolved.holes, ["h_title", "h_sum", "h_body", "h_stitle", "h_stext"])
}

// A card identity and a library identity never supply each other's missing field.
{
  const ri = await loadCard("ri")
  const inherited = { name: "张三", text: "剑客", yields: true }
  for (const [card, pick, name, profile] of [
    [ri, inherited, undefined, ri.persona!.text],
    [ri, { name: "张三", text: "" }, "张三", undefined],
    [{ ...ri, persona: { name: "罗伊" } }, { name: "", text: "剑客" }, undefined, "剑客"],
    [ri, { name: "", text: "" }, undefined, undefined],
    [ri, null, undefined, undefined],
    [ri, { name: "", text: "{{world.missing}}" }, undefined, undefined],
    [ri, { name: "张三", text: " {{world.missing}} " }, "张三", undefined],
    [{ ...ri, pov: "none" }, inherited, undefined, undefined],
    [{ ...ri, pov: "none" }, { name: "张三", text: "剑客" }, undefined, undefined],
  ] as const) {
    const r = resolve(card, { persona: pick })
    const world = worldBlock(checkBackground(r))
    assert.equal(r.names.user, name)
    assert.equal(world.match(/<name>(.*?)<\/name>/s)?.[1], name)
    assert.equal(world.match(/<profile>(.*?)<\/profile>/s)?.[1], profile)
    assert.equal(world.includes('<persona role="player_character">'), Boolean(name || profile))
  }
}

// ───────── The holes, four ways ─────────
{
  const rows: Rows = {
    defaultPack: row("base", {
      names: { place: "贝克兰德" },

      entries: [
        { id: "good", text: "E {{place}}." },
        { id: "bad", text: "E-NO {{missing}}." },
        { activation: "always" as const, id: "head-good", text: "F {{place}}" },
        { activation: "always" as const, id: "head-bad", text: "F-NO {{missing}}" },
        { activation: "always" as const, id: "tg", text: "T {{place}}", at: "tail" },
        { activation: "always" as const, id: "tb", text: "T-NO {{missing}}", at: "tail" },
      ],
      snippets: [
        { name: "good", text: "S {{place}}", after: "{{place}}" },
        { name: "bad", text: "S-NO {{missing}}" },
        { name: "badafter", text: "S", after: "{{after}}" },
      ],
      products: [
        { id: "good", text: "Q {{place}}" },
        { id: "bad", text: "Q-NO {{missing}}" },
      ],
    }),
  }
  const R = resolve({ ...chat, lore: [] }, rows)
  assert.deepEqual(
    R.standing.map((f) => f.text),
    ["F 贝克兰德", "F-NO {{missing}}"],
  )
  assert.deepEqual(
    R.tail.map((f) => f.text),
    ["T 贝克兰德", "T-NO {{missing}}"],
  )
  assert.deepEqual(
    R.entries.filter((e) => !e.activation).map((e) => e.text),
    ["E 贝克兰德.", "E-NO {{missing}}."],
  )
  assert.deepEqual(
    R.snippets.filter((s) => /good|bad/.test(s.name)).map((s) => [s.name, s.text, s.after]),
    [
      ["good", "S 贝克兰德", "贝克兰德"],
      ["bad", "S-NO {{missing}}", undefined],
      ["badafter", "S", "{{after}}"],
    ],
  )
  const by = (id: string) => R.products.find((p) => p.id === id)!
  assert.deepEqual(by("good").text, "Q 贝克兰德")
  assert.deepEqual(by("bad").text, "Q-NO {{missing}}")
  // Unbound names are listed once in order of appearance.
  assert.deepEqual(R.holes, ["missing", "after"])
}

// ───────── The card's own holes (#170): they stay in its text as written; written over, they do not count ─────────
{
  const card: Card = {
    ...chat,

    greetings: [{ text: "早安，{{user}}" }],
    lore: [
      {
        id: "l",
        layers: ["L."],
        sections: [{ id: "s", text: "SEC {{sec}}" }],
        unlock: { all: [] },
        offer: { any: [] },
      },
      { activation: "always" as const, id: "setting", text: "S {{place}}" },
      { activation: "always" as const, id: "off", text: "OFF {{offhole}}", enabled: false },
    ],
  }
  const R = resolve(card, {})
  // no fallback name: `user` is a hole like any other; a disabled fragment is not in force; a section is scanned
  assert.deepEqual(R.holes, ["user", "sec", "place"])
  assert.equal(R.standing.find((f) => f.source?.entryId === "setting")!.text, "S {{place}}")
  // a persona, a local name, a player's slot text over the card's: each closes its hole
  const named = resolve(card, {
    local: {
      id: "local",
      name: "local",
      card: card.id,
      names: { sec: "节", place: "山" },
    },
    persona: { name: "阿青", text: "P" },
  })
  assert.deepEqual(named.holes, [])
  // A card product keeps its wording and its hole even under a mounted pack.
  const asked: Card = {
    ...chat,
    products: [{ id: "q", text: "Q {{x}}", shape: { kind: "text" }, role: "theater" }] as Card["products"],
  }
  const q = resolve(asked, {}).products.find((p) => p.id === "q")!
  assert.deepEqual(q.text, "Q {{x}}")
  const reworded = resolve(asked, {
    packs: [row("p", { products: [{ id: "q", text: "Q {{z}}" }] })],
    local: here({ mounts: ["p"] }),
  })
  assert.deepEqual(reworded.products.find((p) => p.id === "q")!.text, "Q {{x}}")
  // An ensemble card can run a theater with an unbound character name.
  const ensemble = resolve(
    { ...chat, greetings: [], lore: [] },
    { defaultPack: row("base", { products: [{ id: "aside", text: "{{char}} 的旁白" }] }) },
  )
  assert.deepEqual(ensemble.holes, ["char"])
  assert.equal(ensemble.products.find((p) => p.id === "aside")!.text, "{{char}} 的旁白")
}

// Mounting the default pack moves it to that rank, once.
{
  const mounted = resolve(card, { defaultPack: packA, packs, local: here({ mounts: ["B", "A"] }) })
  assert.deepEqual(
    mounted.standing.map((e) => e.text),
    ["CARD", "B", "A", "VOICE-A"],
  )
}

// ───────── `from` and the one redaction ─────────
{
  const c: Card = {
    ...chat,
    lore: [
      { activation: "always" as const, id: "style", text: "SECRET" },
      { activation: "always" as const, id: "t", text: "TAIL-SECRET", at: "tail" },
    ],
    products: [{ role: "world" as const, id: "scene", text: "PRODUCT-SECRET", shape: { kind: "text" } }],
    lexicon: [{ pattern: "LEXICON-SHOWN", max: 3 }], // a ban is a prompt, to a player too: it goes whole
  }
  const R = shown(
    resolve(c, {
      defaultPack: row("base", {
        entries: [{ activation: "always" as const, id: "mine", text: "MINE" }],
        products: stockProducts.filter((p) => p.id === "notes"),
      }),
      packs: [row("mine", { lexicon: [{ pattern: "LOCAL-OFF", enabled: false }] })],
      local: here({ mounts: ["mine"] }),
    }),
  )
  const wire = JSON.stringify(R)
  assert.ok(wire.includes("PRODUCT-SECRET") && wire.includes("TAIL-SECRET") && !wire.includes('"text":"SECRET"'), wire)
  assert.equal(R.products.find((p) => p.id === "scene")!.from, "card")
  assert.ok("text" in R.products.find((p) => p.id === "notes")!) // a pack's question is the player's to read
  assert.ok(wire.includes("MINE"))
  assert.deepEqual(R.lexicon, [
    { pattern: "LOCAL-OFF", enabled: false, from: "mine" },
    { pattern: "LEXICON-SHOWN", max: 3, from: "card" },
  ])
  // cardView carries it, with the card's own projection beside it
  const v = cardView(c, {})
  assert.ok(JSON.stringify(v).includes("PRODUCT-SECRET"))
}

// ───────── A session: rows read per request ─────────
const canned = {
  inner: "I",
  town: "GOSSIP",
  notes: "N1",
  options: ["A", "B", "C", "D"],
  people: [],
  scene: { place: "P", present: [] },
}
const picks: string[][] = [] // the lookup's next answers
const prose = { text: "hello world" }
const model = () =>
  fake((o) => {
    const doc = readStage(o)
    if (doc.phase === "lookup") {
      const refs = o.prompt.some((m) => m.role === "tool") ? [] : (picks.shift() ?? [])
      return refs.length
        ? { text: "", toolCalls: [{ name: "read_context", input: { refs: refs.map((r) => `pack:${r}`) } }] }
        : { text: "Done" }
    }
    return doc.phase === "narrate" ? prose : defaultAnswer(doc, canned)
  })
const asked = (es: readonly Event[], phase: string) =>
  es.flatMap((e) => (e.kind === "call" && e.phase === phase ? [e.msgs] : [])).at(-1)
const texts = (msgs: readonly Message[] | undefined) =>
  (msgs ?? []).map((m) =>
    typeof m.content === "string" ? m.content : m.content.map((c) => ("text" in c ? c.text : "")).join(""),
  )
const mount = (...mounts: string[]) => here({ mounts })

// Missing custom text preserves the other switch sentences in the actual narrate request.
for (const povText of ["", "{{missing}}"]) {
  const S = makeSession({
    card: chat,
    rows: () => ({
      defaultPack: row("base", {
        switches: { pov: "second", echo: false },
        switchSentences: { "pov.second": povText },
      }),
    }),
    model,
  })
  const messages = texts(asked(await collect(S.act(null, { text: "one" })), "narrate")).join("\n")
  const say = resolve(chat, {}).switches.sentences
  assert.ok(messages.includes(say["echo.false"].text))
  assert.equal(messages.includes(DEFAULT_SWITCH_SENTENCES["pov.second"]), !povText)
  assert.equal(messages.includes("{{missing}}"), Boolean(povText))
}

// Decision receives the resolved identity plus just the card-owned standing body.
{
  const rows = resolve(
    {
      ...card,
      persona: { text: "Identity {{fields.rank}}" },
      lore: [
        ...card.lore,
        { id: "off", text: "disabled", enabled: false, activation: "always" },
        { id: "manual", text: "manual", access: { model: false, player: true } },
        { id: "tail", text: "writing tail", activation: "always", at: "tail" },
        { id: "locked", text: "dynamic", activation: "always", unlock: { path: "fields.rank", is: 3 } },
        { id: "sectioned", text: "Town", activation: "always", sections: [{ id: "spoiler", text: "hidden section" }] },
      ],
    },
    { defaultPack: packA },
  )
  assert.deepEqual(
    checkBackground(rows, { fields: { rank: 3 } }).map((m) => m.text),
    ["Identity 3", "CARD", "Town"],
  )
}
// A disabled entry and all its sections leave the layer before name resolution.
{
  const trace = resolveWithTrace(chat, {
    defaultPack: row("p", {
      entries: [
        {
          id: "unused",
          title: "  Unused  ",
          text: "{{missing_name}}",
          enabled: false,
          sections: [{ id: "child", text: "{{missing_child}}" }],
        },
      ],
    }),
  })
  assert.deepEqual(trace.resolved.entries, [])
  assert.deepEqual(trace.resolved.holes, [])
  assert.deepEqual(
    trace.omitted
      .filter((x) => x.category === "entry")
      .map((x) => [x.reason, x.label, x.source.entryId, x.source.resourceId, x.source.path]),
    [["disabled", "Unused", "p/unused", "pack:p/unused", "entries.unused"]],
  )
}

// The lookup index, and replay once the pack is gone.
{
  const packA = row("packA", {
    entries: [
      { id: "x", text: "The first sentence. The rest of it." },
      { activation: "always" as const, id: "style", text: "PACK-STYLE" },
      { activation: "always" as const, id: "taste", text: "PACK-TAIL", at: "tail" },
    ],
  })
  const packB = row("packB", { entries: [{ id: "y", text: "Unmounted." }] })
  const c = { ...chat, lore: [{ id: "own", layers: ["The card's own."], unlock: { all: [] }, offer: { any: [] } }] }
  const rows: Rows & { packs: Layer[] } = { local: mount("packA"), packs: [packA, packB] }
  const S = makeSession({
    card: c,
    rows: () => rows,
    model,
    policy: { budget: 0, keep: 1, block: 1 }, // the fold reads what was delivered: costIn, the summary
  })
  picks.push(["packA/x"])
  const first = await collect(S.act(null, { text: "one" }))
  const n1 = nodeOf(first)
  const lookup = texts(asked(first, "lookup")).join("\n")
  assert.ok(!lookup.includes("packA/x="), lookup) // prefixed, the hook is the first sentence
  assert.ok(!lookup.includes("own="), lookup)
  assert.ok(!lookup.includes("packB"), lookup) // not mounted, not readable
  assert.ok(!lookup.includes("The rest of it"), lookup)
  assert.equal(n1.delivered[0].text, "The first sentence. The rest of it.")
  assert.deepEqual(
    n1.playerCatalog.map((e) => e.resourceId),
    ["pack:packA/x"], // player catalog is independent of model residency
  )
  // the frame: the row's slot in the head, its tail fragment last in narrate alone
  const narrate = texts(asked(first, "narrate"))
  assert.ok(narrate.some((t) => t.includes("PACK-STYLE")))
  assert.match(narrate.at(-1)!, /^<writing_tail>\n.*\n<item>\nPACK-TAIL\n<\/item>\n<\/writing_tail>$/)
  assert.ok(!texts(asked(first, "record")).some((t) => t.includes("PACK-TAIL")))
  const second = await collect(S.act(n1.id, { text: "two" }))
  const n2 = nodeOf(second)
  assert.ok(texts(asked(second, "narrate")).some((t) => t.includes("The first sentence. The rest of it.")))

  // Unmounted, read on the next request: nothing throws, the old node's delivery reads "", the frame and the index drop
  // it, and no empty message reaches the provider, from the transcript or from a reword reusing the read.
  rows.local = mount()
  assert.deepEqual(S.node(n1.id).delivered, n1.delivered)
  assert.deepEqual(
    S.snapshot().nodes.map((n) => n.id),
    [n1.id, n2.id],
  )
  const third = await collect(S.act(n2.id, { text: "three" }))
  const narrated = texts(asked(third, "narrate"))
  assert.ok(!narrated.some((t) => t === ""))
  assert.ok(!narrated.some((t) => t.includes("PACK-STYLE")))
  const sib = await collect(S.reword(n1.id))
  assert.ok(!texts(asked(sib, "narrate")).some((t) => t === ""))
  assert.ok(texts(asked(sib, "narrate")).some((t) => t.includes("The rest of it.")))

  // Deleted from the library while still mounted: the id is skipped, the same.
  rows.local = mount("packA")
  rows.packs.length = 0
  assert.deepEqual(S.node(n1.id).delivered, n1.delivered)
  assert.equal(S.snapshot().head, nodeOf(sib).id)
}

// Narration and settlement each resolve their own request configuration; retry can run independently.
{
  let reads = 0
  const S = makeSession({
    card: { ...chat, lore: [{ id: "l", layers: ["L."], unlock: { all: [] }, offer: { any: [] } }] },
    rows: () => (reads++, {}),
    model,
  })
  reads = 0
  const n = nodeOf(await collect(S.act(null, { text: "one" })))
  assert.equal(reads, 2)
  reads = 0
  S.node(n.id)
  S.snapshot()
  assert.equal(reads, 2)
}

// The lexicon: merged by pattern (highest rank wins; enabled: false switches off a lower rank's); `polish: false` turns the stage off.
{
  prose.text = "hello world ".repeat(20) // over the polish floor
  const slop = row("slop", {
    lexicon: [
      { pattern: "hello", hint: "PACK-HINT" },
      { pattern: "world", hint: "WORLD-HINT" },
    ],
  })
  const session = (r: Rows) =>
    makeSession({ card: { ...chat, lexicon: [{ pattern: "hello", hint: "CARD-HINT" }] }, rows: () => r, model })
  // local overrides "hello" over pack and card; distinct pattern "world" from pack still stands after it
  const es = await collect(
    session({
      packs: [slop, row("mine", { lexicon: [{ pattern: "hello", hint: "MINE-HINT" }] })],
      local: here({ mounts: ["slop", "mine"] }),
    }).act(null, { text: "x" }),
  )
  const polish = texts(asked(es, "polish")).join("\n")
  assert.ok(polish.includes("MINE-HINT; WORLD-HINT"), polish)
  assert.ok(!polish.includes("PACK-HINT") && !polish.includes("CARD-HINT"), polish)
  // local enabled: false switches off the mounted pack's and card's pattern: no polish call
  const muted = await collect(
    session({
      packs: [
        row("slop", { lexicon: [{ pattern: "hello", hint: "PACK-HINT" }] }),
        row("mine", { lexicon: [{ pattern: "hello", enabled: false }] }),
      ],
      local: here({ mounts: ["slop", "mine"] }),
    }).act(null, { text: "x" }),
  )
  assert.equal(asked(muted, "polish"), undefined)
  // density ceiling in session: prose has 20 "hello" in 240 chars (~83/1000) -> max: 100 skips polish, max: 50 triggers it
  const underCap = await collect(
    session({
      packs: [row("cap", { lexicon: [{ pattern: "hello", hint: "CAP-HINT", max: 100 }] })],
      local: here({ mounts: ["cap"] }),
    }).act(null, { text: "x" }),
  )
  assert.equal(asked(underCap, "polish"), undefined)
  const overCap = await collect(
    session({
      packs: [row("cap", { lexicon: [{ pattern: "hello", hint: "CAP-HINT", max: 50 }] })],
      local: here({ mounts: ["cap"] }),
    }).act(null, { text: "x" }),
  )
  assert.ok(texts(asked(overCap, "polish")).join("\n").includes("CAP-HINT"))
  const off = await collect(
    session({ defaultPack: row("base", { switches: { polish: false } }) }).act(null, { text: "x" }),
  )
  assert.equal(asked(off, "polish"), undefined)
  const unmounted = await collect(
    makeSession({ card: chat, rows: () => ({ packs: [slop] }), model }).act(null, { text: "x" }),
  )
  assert.equal(asked(unmounted, "polish"), undefined)
}

// A row's product: asked by record, saved on a node, demandable when off; a lock's refusal leaves the session open.
{
  prose.text = "hello"
  const recordAsks = (es: readonly Event[], line: string) =>
    es.some((e) => e.kind === "call" && e.phase === "record" && texts(e.msgs).join("\n").includes(line))
  const town = { id: "town", label: "T", text: "The town's gossip." }
  const rows: Rows = { packs: [row("t", { products: [{ ...town, on: true }] })], local: mount("t") }
  const S = makeSession({ card: chat, rows: () => rows, model })
  const es = await collect(S.act(null, { text: "a" }))
  assert.ok(recordAsks(es, "town: The town's gossip."))
  const n1 = nodeOf(es)
  assert.equal(n1.turn.products.town, "GOSSIP")
  assert.equal(proseOf(n1.turn).trim(), "hello")
  // off, read per request: not asked, still there for a demand
  prose.text = "hello"
  rows.packs = [row("t", { products: [{ ...town, on: false }] })]
  const off = await collect(S.act(n1.id, { text: "b" }))
  assert.ok(!recordAsks(off, "town: "))
  const n2 = nodeOf(off)
  assert.equal(n2.turn.products.town, undefined)
  const declared = S.layer.products.find((p) => p.id === "town")!
  assert.deepEqual([kindOf(declared), declared.on, declared.text, declared.from], ["theater", false, town.text, "t"])
  canned.town = "DEMANDED"
  assert.equal(nodeOf(await collect(S.demand(n2.id, "town"))).turn.products.town, "DEMANDED")
  // the local row's `on` over the pack's
  prose.text = "hello"
  rows.local = here({ mounts: ["t"], products: [{ id: "town", on: true }] })
  assert.ok(recordAsks(await collect(S.act(n2.id, { text: "c" })), "town: "))
  // a patch on the default pack's record product rewords its question where record asks it
  rows.defaultPack = row("base", { products: stockProducts })
  rows.packs = [row("mine", { products: [{ id: "notes", text: "MY-NOTES", on: true }] })]
  rows.local = here({ mounts: ["mine"] })
  assert.ok(
    texts(asked(await collect(S.act(n2.id, { text: "d" })), "record"))
      .join("\n")
      .includes("notes: MY-NOTES"),
  )

  // a refused row opens: a new id with no text, in the ledger, and the session runs as it would without
  const refused = makeSession({
    card: chat,
    rows: () => ({ defaultPack: row("base", { products: [{ id: "x", label: "X" }] }) }),
    model,
  })
  assert.deepEqual(
    refused.layer.dropped.map((d) => d.id),
    ["x"],
  )
  assert.equal(
    refused.layer.products.some((p) => p.id === "x"),
    false,
  )
  await collect(refused.act(null, { text: "x" }))

  // Hat.deliver schema accepts "text" | "tool" | omitted and rejects invalid modes
  const decodeHat = Schema.decodeUnknownSync(Hat)
  assert.equal(decodeHat({ id: "h1", name: "Plain" }).deliver, undefined)
  assert.equal(decodeHat({ id: "h2", name: "Text", deliver: "text" }).deliver, "text")
  assert.equal(decodeHat({ id: "h3", name: "Tool", deliver: "tool" }).deliver, "tool")
  assert.throws(() => decodeHat({ id: "h4", name: "Bad", deliver: "xml" }))

  // Legacy 3-slot Hat decodes unchanged; full protocol-shell Hat decodes all slots, tool handshakes, and reasoning
  const legacyHat = decodeHat({
    id: "legacy",
    name: "Legacy",
    narrate: { head: [{ role: "system", text: "S" }], tail: [{ role: "assistant", text: "A" }] },
    review: { head: [{ role: "user", text: "R" }] },
  })
  assert.equal(legacyHat.narrate?.lead, undefined)
  assert.equal(legacyHat.narrate?.turn, undefined)
  assert.equal(hatHasToolHandshake(legacyHat), false)

  const richHat = decodeHat({
    id: "rich",
    name: "Rich Shell",
    deliver: "tool",
    narrate: {
      lead: [{ role: "system", text: "Lead" }],
      head: [{ role: "tool", toolName: "ping", toolInput: '{"x":1}', text: "pong", toolCallId: "c1", reasoning: "R" }],
      turn: [{ role: "user", text: "Before input" }],
      tail: [{ role: "assistant", text: "", reasoning: "Prefill thought" }],
    },
    review: {
      head: [{ role: "tool", toolName: "audit", text: "clean" }],
    },
  })
  assert.equal(richHat.narrate?.lead?.length, 1)
  assert.equal(richHat.narrate?.turn?.length, 1)
  assert.equal(hatHasToolHandshake(richHat, "narrate"), true)
  assert.equal(hatHasToolHandshake(richHat, "review"), true)
  assert.equal(hatEntryActive({ role: "assistant", text: "", reasoning: "think" }), true)
  assert.equal(hatEntryActive({ role: "assistant", text: "  ", reasoning: " " }), false)
  assert.equal(hatEntryActive({ role: "user", text: "", reasoning: "ignored" }), false)
  assert.equal(hatEntryActive({ role: "tool", toolName: "  ", text: "out" }), false)
  assert.equal(hatEntryActive({ role: "tool", toolName: "ok", text: "" }), true)
  assert.throws(() =>
    decodeHat({ id: "bad-tool", name: "Bad", narrate: { head: [{ role: "tool", text: "no-name" }] } }),
  )
}

// The delivery tool and the wrap on a hat (#220, #221): one stored shape, a name every model accepts
{
  const toolHat = Schema.decodeUnknownSync(Hat)({
    id: "t",
    name: "T",
    deliver: "tool",
    wrap: true,
    tool: { name: "actual_content", description: "  ", param: "Every word." },
  })
  assert.deepEqual(normalizeHatDelivery(toolHat), {
    id: "t",
    name: "T",
    deliver: "tool",
    toolChoice: "auto",
    wrap: true,
    tool: { name: "actual_content", param: "Every word." },
  })
  assert.equal(hatWraps(toolHat), true)
  assert.equal(hatToolName(toolHat), "actual_content")
  // text delivery keeps none of it; an empty tool and wrap: false go
  assert.deepEqual(normalizeHatDelivery({ ...toolHat, deliver: "text" }), { id: "t", name: "T", deliver: "text" })
  assert.deepEqual(normalizeHatDelivery({ id: "u", name: "U", toolChoice: "force", wrap: true, tool: { name: "x" } }), {
    id: "u",
    name: "U",
  })
  assert.deepEqual(normalizeHatDelivery({ id: "v", name: "V", deliver: "tool", wrap: false, tool: { name: " " } }), {
    id: "v",
    name: "V",
    deliver: "tool",
    toolChoice: "auto",
  })
  assert.equal(hatWraps({ deliver: "text", wrap: true }), false)
  assert.equal(hatWraps({ deliver: "tool" }), false)
  assert.equal(hatToolName({ deliver: "tool" }), "narrative")
  assert.equal(hatToolName({ deliver: "text", tool: { name: "x" } }), undefined)
  // the name: checked with the provider's own words
  assert.equal(hatToolProblem(toolHat), undefined)
  assert.equal(hatToolProblem({}), undefined)
  assert.match(hatToolProblem({ tool: { name: "9 lives" } }) ?? "", /is not one every model accepts/)
  assert.match(hatToolProblem({ tool: { name: "x".repeat(65) } }) ?? "", /at most 64/)
}

// Card.povText (#274): overrides the default sentence for card.pov, and yields when the player picks another pov
{
  const card: Card = { ...chat, pov: "none", povText: "全知第三人称，镜头自由切换。" }
  const r1 = resolve(card, { local: here({ card: card.id }) })
  assert.equal(r1.switches.value.pov, "none")
  assert.equal(r1.switches.effectivePovLine, "全知第三人称，镜头自由切换。")
  assert.match(r1.frame.find((f) => f.id === "pov")?.text ?? "", /全知第三人称，镜头自由切换。/)

  const r2 = resolve(card, { local: here({ card: card.id, switches: { pov: "first" } }) })
  assert.equal(r2.switches.value.pov, "first")
  assert.equal(r2.switches.effectivePovLine, DEFAULT_SWITCH_SENTENCES["pov.first"])
  assert.equal(r2.frame.find((f) => f.id === "pov")?.text, DEFAULT_SWITCH_SENTENCES["pov.first"])

  // An orphan card.povText without card.pov must not graft onto a default pack's pov
  const orphan: Card = { ...chat, pov: undefined, povText: "不应生效的孤儿视角。" }
  const r3 = resolve(orphan, { defaultPack: row("def", { switches: { pov: "second" } }) })
  assert.equal(r3.switches.value.pov, "second")
  assert.equal(r3.switches.effectivePovLine, DEFAULT_SWITCH_SENTENCES["pov.second"])

  const mixed = resolveWithTrace(
    { ...chat, pov: "second", povText: "{{char}}看着{{user}}。", names: { char: "阿青" } },
    {
      local: here({ mounts: ["voice"], switches: { echo: false } }),
      packs: [row("voice", { switches: { agency: "strict" } })],
      persona: null,
    },
  )
  assert.equal(mixed.resolved.switches.effectivePovLine, "阿青看着{{user}}。")
  assert.equal(mixed.resolved.switches.active.pov?.from, "card")
  assert.deepEqual(
    mixed.sources.frame.map((f) => f.from),
    ["card", "harness", "harness"],
  )
  assert.deepEqual(
    shown(mixed.resolved).frame.map((f) => "text" in f),
    [true, true, true],
  )
  assert.deepEqual(mixed.omitted, [])
}

// Two packs share an ID. Only independent declarations from the named pack qualify for a pick.
{
  const selected = row("A", {
    products: [
      { id: "inner", on: true },
      { id: "inner", text: "draft" },
      { id: "inner", text: "Aside for {{char}}", trigger: "demand" },
      { id: "inner", text: "invalid", surface: "composer" },
    ],
  })
  const lower = row("B", { products: [{ id: "inner", text: "B's version", on: false }] })
  const ref = { id: "inner", fromPack: "A", on: true }
  const local = here({ mounts: ["B"], names: { char: "Alice" }, products: [{ id: "inner", on: false }, ref] })
  const actual = (packs: Layer[], card: Card = chat, mine: Local = local) => resolve(card, { packs, local: mine })
  const item = (res: ReturnType<typeof actual>) =>
    res.products.filter((p) => p.id === "inner").map((p) => [p.from, p.text, p.on, p.trigger])
  assert.deepEqual([...standaloneProducts(selected).keys()], ["inner"])
  const inner = (result: ReturnType<typeof actual>) => result.products.find((product) => product.id === "inner")!
  const picked = actual([selected, lower])
  assert.deepEqual(item(picked), [["A", "Aside for Alice", true, "demand"]])
  assert.equal(inner(picked).rawText, "Aside for {{char}}")
  assert.equal(inner(picked).inheritedFrom, "B")
  assert.equal(inner(actual([selected])).inheritedFrom, null)
  for (const packs of [[lower], [row("A", { products: [{ id: "inner", on: true }] }), lower]]) {
    const fallback = actual(packs)
    assert.deepEqual(item(fallback), [["B", "B's version", false, undefined]])
    assert.equal(inner(fallback).inheritedFrom, undefined)
    assert.equal(inner(fallback).rawText, undefined)
  }
  const card: Card = {
    ...chat,
    products: [
      { id: "inner", role: "theater", shape: { kind: "text" }, text: "Card body", trigger: "demand", on: false },
    ],
  }
  const blocked = actual([selected], card)
  assert.deepEqual(blocked.cardProducts, ["inner"])
  assert.equal(inner(blocked).inheritedFrom, undefined)
  assert.deepEqual(item(blocked), [["card", "Card body", false, "demand"]])
  assert.deepEqual(
    blocked.dropped.map((x) => x.why),
    ["card already defines this product"],
  )
  assert.equal(resolveWithTrace(card, { packs: [selected], local }).omitted[0]?.category, "product")
  assert.deepEqual(item(actual([selected], card, here({ products: [ref, { id: "inner", on: true }] }))), [
    ["card", "Card body", true, "demand"],
  ])
}

// Switching away from the card's perspective and back restores its words and free-narration rules.
{
  const card = await loadCard("yandao")
  const starter = createStarterPack()
  const rows = { defaultPack: starter, persona: { name: "Reader", text: "Profile" } }
  assert.deepEqual(starter.switchSentences, DEFAULT_SWITCH_SENTENCES)
  for (const pov of [undefined, "first", "none"] as const) {
    const { resolved, sources } = resolveWithTrace(card, {
      ...rows,
      local: here({ switches: { ...(pov && { pov }), echo: true, agency: "free" } }),
    })
    const source = sources.frame.find((s) => s.label === "pov")
    if (pov === "first") {
      assert.deepEqual([source?.kind, source?.packId, source?.path], ["pack", starter.id, "switchSentences.pov.first"])
    } else {
      assert.deepEqual([source?.kind, source?.cardId, source?.path], ["card", card.id, "povText"])
      assert.equal(resolved.switches.effectivePovLine, card.povText)
      assert.equal(resolved.holes.includes("user"), false)
      assert.ok(resolved.frame.every((f) => !f.persona && f.id !== "echo" && f.id !== "agency"))
    }
  }
}

console.log("layer ok")
