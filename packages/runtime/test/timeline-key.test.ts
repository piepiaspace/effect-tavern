import { it } from "@effect/vitest"
import { fake } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
// `timelineKey` (session.ts) against `timeline()` itself: a story tree is played once on 渡口 (world, media-bound
// chronicles, a theater product, a `latest` view, readouts, lore) under a pack with an invocable standing entry, then
// replayed on mutated cards and rows. What the key strips must leave every node as it was; what it keeps must move it.
import { validateCard } from "../src/author.ts"
import type { Card } from "../src/card.ts"
import { PackId, ProductId, ResourceId } from "../src/ids.ts"
import type { Rows } from "../src/layer.ts"
import * as Log from "../src/log.ts"
import type { Product } from "../src/product.ts"
import { timelineKey } from "../src/assembly.ts"
import { makeSession, outcome } from "../src/session.ts"
import { parseCard } from "../support/author.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const ferry = validateCard(
  parseCard(readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")),
).card!
// the theater product on, so turns carry it; banned words of its own
const card: Card = {
  ...ferry,
  products: ferry.products!.map((p) => (p.id === "inner" ? { ...p, on: true } : p)),
  lexicon: [{ id: "sigh", pattern: "不由得.{0,8}" }],
}
const pin = ResourceId.make("pack:starter/pin")
const rows: Rows = {
  pack: {
    id: PackId.make("starter"),
    name: "写作包",
    entries: [
      // a standing face the player may invoke: its chip has no delivery, so its title comes from the pack
      {
        id: "pin",
        title: "{{char}}的规矩",
        text: "PIN BODY",
        activation: "always",
        access: { model: true, player: true },
      },
      { id: "aside", title: "旁白", text: "ASIDE BODY" },
    ],
    products: [
      {
        id: ProductId.make("options"),
        label: "行动选项",
        role: "theater",
        surface: "composer",
        shape: { kind: "list", max: 4 },
        text: "Four inputs that could come next.",
      },
      {
        id: ProductId.make("notes"),
        label: "事件摘要",
        role: "chronicle",
        shape: { kind: "list" },
        fold: "append",
        feed: true,
        text: "What the scene settled.",
      },
    ],
    lexicon: [{ id: "breath", pattern: "倒吸一口凉气" }],
    snippets: [{ id: "look", name: "环顾", text: "我环顾{{place}}" }],
  },
}
const model = fake((o) => defaultAnswer(readStage(o), { inner: "心声", options: ["上船", "等潮"], notes: ["记下"] }))

// greet, act, act with the standing face invoked, a swipe of it (a branch), and one more act on the swipe
const played = makeSession({ card, rows: () => rows, model: () => model })
const root = played.greet(card.greetings[0]).node!
const first = await Effect.runPromise(outcome(played.act(root.id, { text: "上船" })))
const invoked = await Effect.runPromise(outcome(played.act(first.id, { text: "讲讲规矩", invoke: [pin] })))
const swiped = await Effect.runPromise(outcome(played.swipe(invoked.id)))
await Effect.runPromise(outcome(played.act(swiped.id, { text: "开船" })))
const story = Log.snapshot(played.log)
const replay = (c: Card, r: Rows) =>
  makeSession({ card: c, rows: () => r, model: () => model, store: { read: () => story, write: () => {} } })

const base = { key: timelineKey(card, rows), timeline: replay(card, rows).timeline() }

it("the played story exercises what the timeline projects", () => {
  const nodes = base.timeline.nodes
  assert.equal(nodes.length, 5)
  assert.ok(nodes.some((n) => n.invocations.some((c) => c.resourceId === pin && c.title === "老艄公的规矩")))
  assert.ok(nodes.some((n) => n.theater.inner === "心声"))
  assert.ok(nodes.some((n) => n.media?.illustrations?.length))
  assert.ok(nodes.some((n) => n.latestContext))
})

// ───────── stripped: the key and the timeline both stand ─────────
const Mutation = {
  on: Schema.Boolean,
  text: Schema.Boolean,
  label: Schema.Boolean,
  trigger: Schema.Boolean,
  surface: Schema.Boolean,
  fold: Schema.Boolean,
  feed: Schema.Boolean,
  recall: Schema.Boolean,
  chronicle: Schema.Literals(["keep", "drop", "add"]),
  entryEnabled: Schema.Boolean,
  entryText: Schema.Boolean,
  fiction: Schema.Boolean,
  greetings: Schema.Boolean,
  guard: Schema.Boolean,
  director: Schema.Boolean,
  lore: Schema.Boolean,
  cardLexicon: Schema.Literals(["keep", "disable", "text", "add", "drop"]),
  packLexicon: Schema.Literals(["keep", "disable", "text", "add", "drop"]),
  snippets: Schema.Literals(["keep", "text", "add", "drop"]),
}
type Mutation = { readonly [K in keyof typeof Mutation]: (typeof Mutation)[K]["Type"] }

const diary: Product = {
  id: ProductId.make("diary"),
  role: "chronicle",
  shape: { kind: "text" },
  text: "A line for the diary.",
}
const lexiconMutation = (
  m: (typeof Mutation)["cardLexicon"]["Type"],
  lexicon: NonNullable<Card["lexicon"]>,
): Card["lexicon"] => {
  if (m === "disable") return lexicon.map((e) => ({ ...e, enabled: false }))
  if (m === "text") return lexicon.map((e) => ({ ...e, pattern: e.pattern + "了", tag: "filler" as const }))
  if (m === "add") return [...lexicon, { id: "chill", pattern: "不寒而栗" }]
  if (m === "drop") return []
  return lexicon
}
const snippetMutation = (
  m: Mutation["snippets"],
  snippets: NonNullable<NonNullable<Rows["pack"]>["snippets"]>,
): NonNullable<Rows["pack"]>["snippets"] => {
  if (m === "text") return snippets.map((s) => ({ ...s, name: s.name + "四周", text: s.text + "四周" }))
  if (m === "add") return [...snippets, { id: "wait", name: "等", text: "我等{{char}}开口", note: true }]
  if (m === "drop") return []
  return snippets
}
const productMutation =
  (m: Mutation) =>
  <P extends Product>(p: P): P => {
    let q: P = { ...p }
    if (m.on && p.role !== "world") q = { ...q, on: !(p.on ?? true) }
    if (m.text) q = { ...q, text: p.text + " 改写" }
    if (m.label) q = { ...q, label: `改名${p.id}` }
    if (m.trigger && p.id === "inner") q = { ...q, trigger: "demand" }
    if (m.surface && p.id === "options") q = { ...q, surface: "theater" }
    if (m.fold && p.id === "notes") q = { ...q, fold: "latest" }
    if (m.feed && p.role === "chronicle") q = { ...q, feed: !p.feed }
    if (m.recall && p.id === "notes") q = { ...q, recall: true }
    return q
  }
const mutate = (m: Mutation): { card: Card; rows: Rows } => {
  const product = productMutation(m)
  const pack = rows.pack!
  return {
    card: {
      ...card,
      products: [...card.products!.map(product), ...(m.chronicle === "add" ? [diary] : [])],
      fiction: m.fiction ? card.fiction.map((f) => ({ ...f, text: `${f.text ?? ""} 改写` })) : card.fiction,
      greetings: m.greetings ? card.greetings.map((g) => ({ ...g, text: `${g.text ?? ""} 改写` })) : card.greetings,
      guard: m.guard ? [...card.guard, "没有提到天气以外的事"] : card.guard,
      director: m.director ? !card.director : card.director,
      lore: m.lore
        ? card.lore.map((e) =>
            e.layers ? { ...e, layers: e.layers.map((l) => l + " 改写") } : { ...e, text: `${e.text ?? ""} 改写` },
          )
        : card.lore,
      lexicon: lexiconMutation(m.cardLexicon, card.lexicon!),
    },
    rows: {
      pack: {
        ...pack,
        entries: pack.entries!.map((e) => ({
          ...e,
          ...(m.entryEnabled && { enabled: false }),
          ...(m.entryText && { text: e.text + " 改写" }),
        })),
        products: pack.products!.filter((p) => m.chronicle !== "drop" || p.role !== "chronicle").map(product),
        lexicon: lexiconMutation(m.packLexicon, pack.lexicon!),
        snippets: snippetMutation(m.snippets, pack.snippets!),
      },
    },
  }
}

it.effect.prop(
  "a stripped change leaves the key and every timeline node as they were",
  Mutation,
  (m) =>
    Effect.sync(() => {
      const changed = mutate(m)
      assert.equal(timelineKey(changed.card, changed.rows), base.key)
      assert.deepEqual(replay(changed.card, changed.rows).timeline(), base.timeline)
    }),
  { arbitrary: { runs: 40 } },
)

// ───────── kept: each change moves the key, with views or without ─────────
const withPin = (r: Rows, title: string): Rows => ({
  pack: { ...r.pack!, entries: r.pack!.entries!.map((e) => (e.id === "pin" ? { ...e, title } : e)) },
})
const kept: Record<string, (c: Card, r: Rows) => { card: Card; rows: Rows }> = {
  "rules.actions": (c, r) => ({
    card: {
      ...c,
      rules: {
        ...c.rules,
        actions: [{ id: "pole", text: "撑篙离岸", roll: 0.5, hit: [{ path: "潮位", add: 1 }], miss: [] }],
      },
    },
    rows: r,
  }),
  "rules.readouts": (c, r) => ({
    card: { ...c, rules: { ...c.rules, readouts: c.rules.readouts!.filter((q) => q.id !== "sky") } },
    rows: r,
  }),
  "a world product's initial": (c, r) => ({
    card: {
      ...c,
      products: c.products!.map((p) => (p.id === "boat" ? { ...p, initial: { aboard: true, moor: "江心" } } : p)),
    },
    rows: r,
  }),
  "lore enabled": (c, r) => ({
    card: { ...c, lore: c.lore.map((e) => (e.id === "baishadu" ? { ...e, enabled: false } : e)) },
    rows: r,
  }),
  "lore unlock": (c, r) => ({
    card: {
      ...c,
      lore: c.lore.map((e) => (e.id === "baishadu" ? { ...e, unlock: { path: "潮位", op: "gte", value: 3 } } : e)),
    },
    rows: r,
  }),
  "card names": (c, r) => ({ card: { ...c, names: { char: "船老大" } }, rows: r }),
  "pack names": (c, r) => ({ card: c, rows: { pack: { ...r.pack!, names: { place: "南岸" } } } }),
  catalogs: (c, r) => ({
    card: {
      ...c,
      catalogs: c.catalogs!.map((cat, i) =>
        i === 0 ? { ...cat, items: [...cat.items, { id: "extra", url: "x.png" }] } : cat,
      ),
    },
    rows: r,
  }),
  heading: (c, r) => ({ card: { ...c, heading: "天气" }, rows: r }),
  "the title of an invoked pack entry": (c, r) => ({ card: c, rows: withPin(r, "渡口规矩") }),
}

it("a change the timeline reads moves the key, on a card with views and on one without", () => {
  const { views: _views, media: _media, ...plain } = card
  for (const c of [card, plain]) {
    const key = timelineKey(c, rows)
    for (const [name, change] of Object.entries(kept)) {
      const next = change(c, rows)
      assert.notEqual(timelineKey(next.card, next.rows), key, name)
    }
  }
  // a chronicle product a media binding reads is projected by its shape (media.ts `projectNodeMedia`), so it stays
  const bound = (c: Card) =>
    timelineKey(
      {
        ...c,
        products: c.products!.map((p) =>
          p.id === "ferry_cg" && p.shape.kind === "table" ? { ...p, shape: { ...p.shape, max: 1 } } : p,
        ),
      },
      rows,
    )
  assert.notEqual(bound(card), base.key)
  assert.equal(bound(plain), timelineKey(plain, rows))
})

// ───────── the chip of an invoked entry once it is off ─────────
it("an invoked pack entry turned off keeps its chip title on past turns", () => {
  const off: Rows = {
    pack: { ...rows.pack!, entries: rows.pack!.entries!.map((e) => (e.id === "pin" ? { ...e, enabled: false } : e)) },
  }
  const chip = (r: Rows) => replay(card, r).timelineNode(invoked.id).invocations
  assert.deepEqual(chip(off), [{ resourceId: pin, title: "老艄公的规矩", source: "pack" }])
  assert.deepEqual(chip(off), chip(rows))
  // the names in force spell it, as they did when it was on
  assert.equal(
    chip({ ...off, local: { id: "l", name: "l", card: card.id, names: { char: "阿公" } } })[0].title,
    "阿公的规矩",
  )
})
