import { laid } from "../support/perform.ts"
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
import type { Theater } from "../src/theater.ts"
import { timelineKey } from "../src/assembly.ts"
import { makeSession, outcome } from "../src/session.ts"
import { parseCard } from "../support/author.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const ferry = validateCard(
  parseCard(readFileSync(resolve(import.meta.dirname, "../../../samples/ferry/ferry.yaml"), "utf8")),
).card!
// the theater on, so turns carry it; banned words of its own
const card: Card = {
  ...ferry,
  theaters: ferry.theaters!.map((p) => (p.id === "inner" ? { ...p, on: true } : p)),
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
    theaters: [
      {
        id: ProductId.make("options"),
        label: "行动选项",
        surface: "composer",
        schema: { type: "array", items: { type: "string" }, maxItems: 4 },
        text: "Four inputs that could come next.",
      },
    ],
    lexicon: [{ id: "breath", pattern: "倒吸一口凉气" }],
    snippets: [{ id: "look", name: "环顾", text: "我环顾{{place}}" }],
  },
}
const model = fake((o) => defaultAnswer(readStage(o), { inner: "心声", options: ["上船", "等潮"] }))

// greet, act, act with the standing face invoked, a swipe of it (a branch), and one more act on the swipe
const played = makeSession({ card, rows: () => rows, model: () => model })
const root = laid(played, card.greetings[0]).node!
const first = await Effect.runPromise(
  outcome(played.perform({ kind: "advance", parent: root.id, input: { text: "上船" } })),
)
const invoked = await Effect.runPromise(
  outcome(played.perform({ kind: "advance", parent: first.id, input: { text: "讲讲规矩", invoke: [pin] } })),
)
const swiped = await Effect.runPromise(outcome(played.perform({ kind: "swipe", node: invoked.id })))
await Effect.runPromise(outcome(played.perform({ kind: "advance", parent: swiped.id, input: { text: "开船" } })))
const story = Log.snapshot(played.log)
const replay = (c: Card, r: Rows) =>
  makeSession({ card: c, rows: () => r, model: () => model, store: { read: () => story, write: () => {} } })

// a timeline less its revision, the holder's clock (each replay counts its own)
const told = (s: ReturnType<typeof replay>) => ({ ...s.timeline(), revision: "", contentRevision: 0 })
const base = { key: timelineKey(card, rows), timeline: told(replay(card, rows)) }

it("the played story exercises what the timeline projects", () => {
  const nodes = base.timeline.nodes
  assert.equal(nodes.length, 5)
  assert.ok(nodes.some((n) => n.invocations.some((c) => c.resourceId === pin && c.title === "老艄公的规矩")))
  assert.ok(nodes.some((n) => n.theater.inner === "心声"))
  assert.ok(nodes.some((n) => n.media?.illustrations?.length))
  assert.ok(nodes.some((n) => n.state))
})

// ───────── stripped: the key and the timeline both stand ─────────
const Mutation = {
  on: Schema.Boolean,
  text: Schema.Boolean,
  label: Schema.Boolean,
  trigger: Schema.Boolean,
  entryEnabled: Schema.Boolean,
  entryText: Schema.Boolean,
  fiction: Schema.Boolean,
  greetings: Schema.Boolean,
  guard: Schema.Boolean,
  lore: Schema.Boolean,
  cardLexicon: Schema.Literals(["keep", "disable", "text", "add", "drop"]),
  packLexicon: Schema.Literals(["keep", "disable", "text", "add", "drop"]),
  snippets: Schema.Literals(["keep", "text", "add", "drop"]),
}
type Mutation = { readonly [K in keyof typeof Mutation]: (typeof Mutation)[K]["Type"] }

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
): NonNullable<NonNullable<Rows["pack"]>["snippets"]> => {
  if (m === "text") return snippets.map((s) => ({ ...s, name: s.name + "四周", text: s.text + "四周" }))
  if (m === "add") return [...snippets, { id: "wait", name: "等", text: "我等{{char}}开口", note: true }]
  if (m === "drop") return []
  return snippets
}
const theaterMutation =
  (m: Mutation) =>
  <P extends Theater>(p: P): P => {
    let q: P = { ...p }
    if (m.on) q = { ...q, on: !(p.on ?? true) }
    if (m.text) q = { ...q, text: p.text + " 改写" }
    if (m.label) q = { ...q, label: `改名${p.id}` }
    if (m.trigger && p.id === "inner") q = { ...q, trigger: "demand" }
    return q
  }
const mutate = (m: Mutation): { card: Card; rows: Rows } => {
  const theater = theaterMutation(m)
  const pack = rows.pack!
  return {
    card: {
      ...card,
      theaters: card.theaters!.map(theater),
      fiction: m.fiction ? card.fiction.map((f) => ({ ...f, text: `${f.text ?? ""} 改写` })) : card.fiction,
      greetings: m.greetings ? card.greetings.map((g) => ({ ...g, text: `${g.text ?? ""} 改写` })) : card.greetings,
      guard: m.guard ? [...card.guard, "没有提到天气以外的事"] : card.guard,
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
        theaters: pack.theaters!.map(theater),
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
      assert.deepEqual(told(replay(changed.card, changed.rows)), base.timeline)
    }),
  { arbitrary: { runs: 40 } },
)

// ───────── kept: each change moves the key, with views or without ─────────
const withPin = (r: Rows, title: string): Rows => ({
  pack: { ...r.pack!, entries: r.pack!.entries!.map((e) => (e.id === "pin" ? { ...e, title } : e)) },
})
const kept: Record<string, (c: Card, r: Rows) => { card: Card; rows: Rows }> = {
  "state.initial": (c, r) => ({
    card: {
      ...c,
      state: {
        ...c.state!,
        initial: { ...(c.state!.initial as Record<string, unknown>), boat: { aboard: true, moor: "江心" } },
      },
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
        i === 0 ? { ...cat, items: [...cat.items, { id: "extra", variants: ["x.png"] }] } : cat,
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
  // a theater's schema is kept in timelineKey because media bindings and views read it
  const bound = (c: Card) =>
    timelineKey(
      {
        ...c,
        theaters: c.theaters!.map((p) => (p.id === "ferry_cg" ? { ...p, schema: { ...p.schema, maxItems: 1 } } : p)),
      },
      rows,
    )
  assert.notEqual(bound(card), base.key)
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
