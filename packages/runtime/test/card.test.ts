// Tests for src/card.ts: the three earlier RPG prototypes written as data, settled by the interpreter.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Schema } from "effect"
import { cuts, drawn, Field, Greeting, decodeCard, decodeRules, makeCard, rollOf, type Beat } from "../src/card.ts"
import { full, loadCard, plain } from "./cards/index.ts"
import { facets } from "../src/assembly.ts"
import { cardView } from "../src/session.ts"
import { holds, lookup } from "../src/cond.ts"
import { fieldMeta } from "../src/field-meta.ts"

// ───────── the session's self-check card as data: fight (judged chance) / rest / talk, gold and hp with bounds ─────────
const tavern = makeCard(
  decodeRules({
    fields: [
      { path: "hp", type: "int", min: 0, max: 100, initial: 100 },
      { path: "gold", type: "int", min: 0, initial: 0 },
      { path: "day", type: "int", initial: 1 },
    ],
    actions: [
      {
        id: "fight",
        text: "fight the foe",
        roll: { judge: "how likely the player wins" },
        hit: [{ path: "gold", add: 25 }, { event: "You win {gold} gold." }],
        miss: [{ path: "hp", add: -55 }, { event: "You take 55 damage." }],
      },
      {
        id: "rest",
        text: "rest",
        do: [{ path: "hp", add: 20 }, { path: "day", add: 1 }, { event: "You rest (hp {hp})." }],
      },
      { id: "talk", text: "talk", do: [{ event: "Nothing happens." }] },
    ],
  }),
)
// Judge chance rides on the beat; the die is the seed. Same chance + new seed = reroll; find one seed each way.
const seedWhere = (p: number, hit: boolean) => {
  for (let s = 1; ; s++) if (rollOf(s) < p === hit) return s
}
let r = tavern.fold(tavern.initial, [{ next: "fight", chance: 0.7, seed: seedWhere(0.7, true) }])
test("a fold settles chances, effects and events", () => {
  assert.deepEqual([r.s.gold, r.events], [25, ["You win 25 gold."]])
  r = tavern.fold(r.s, [{ next: "fight", chance: 0.2, seed: seedWhere(0.2, false) }])
  assert.deepEqual([r.s.hp, r.events], [45, ["You take 55 damage."]])
  r = tavern.fold(r.s, [{ next: "rest", seed: 0 }])
  assert.deepEqual([r.s.hp, r.s.day, r.events], [65, 2, ["You rest (hp 65)."]])
})

test("Bounds clamp instead of failing: resting at 95 hp stops at 100 (§4.2's rule engine)", () => {
  assert.equal(tavern.fold({ ...tavern.initial, hp: 95 }, [{ next: "rest", seed: 0 }]).s.hp, 100)
})

test("A judged action without the chance on the beat is a bug, not a silent default", () => {
  assert.throws(() => tavern.settle(tavern.initial, { next: "fight", seed: 1 }), /judge chance missing/)
})

test("The decide schema carries `chance` only because an available action is judged; its enum is the gate", () => {
  assert.ok(Schema.decodeUnknownSync(tavern.decideSchema(tavern.initial))({ next: "fight", chance: 0.5 }))
  const decide = Schema.decodeUnknownSync(tavern.decideSchema(tavern.initial))
  assert.throws(() => decide({ next: "fight" }), /judge chance missing/)
  assert.throws(() => decide({ next: "fight", chance: 1.1 }))
  assert.deepEqual(decide({ next: "rest" }), { next: "rest" })
  assert.deepEqual(decide({ next: "end" }), { next: "end" })
  assert.equal(
    Schema.toStandardJSONSchemaV1(tavern.decideSchema(tavern.initial))["~standard"].jsonSchema.input({
      target: "draft-07",
    }).type,
    "object",
  )
  assert.throws(() => Schema.decodeUnknownSync(tavern.decideSchema(tavern.initial))({ next: "steal" }))
  assert.throws(() => Schema.decodeUnknownSync(tavern.decideSchema(tavern.initial))({ next: "fight", chance: 1.5 }))
})

test("beats.ts as data: strike / flee, over when hp or foe hits 0, availability gate on flee", () => {
  const duel = makeCard(
    decodeRules({
      fields: [
        { path: "hp", type: "int", min: 0, initial: 40 },
        { path: "foe", type: "int", min: 0, initial: 30 },
        { path: "fled", type: "boolean", initial: false },
      ],
      actions: [
        {
          id: "strike",
          text: "strike",
          roll: 0.6,
          hit: [{ path: "foe", add: -10 }, { event: "strike:hit" }],
          miss: [{ path: "hp", add: -10 }, { event: "strike:miss" }],
        },
        {
          id: "flee",
          text: "flee",
          when: { path: "hp", op: "lt", value: 40 },
          do: [{ path: "fled", set: true }, { event: "fled" }],
        }, // only once hurt
      ],
      over: {
        any: [
          { path: "hp", is: 0 },
          { path: "foe", is: 0 },
          { path: "fled", is: true },
        ],
      },
      cap: 4, // an old card's beat cap: decoded and dropped, a turn is one beat
    }),
  )
  assert.deepEqual(
    duel.available(duel.initial).map((a) => a.id),
    ["strike"],
  ) // flee gated out at full hp
  assert.equal(duel.settle(duel.initial, { next: "flee", seed: 1 }).s.fled, true)
  const hit: Beat = { next: "strike", seed: seedWhere(0.6, true) }
  const hits = [hit, hit, hit]
  // Three hits bring foe to 0 and the code ends the fight.
  let d = duel.fold(duel.initial, hits)
  assert.deepEqual([d.s.foe, duel.over(d.s)], [0, true])
  // One miss opens flee; fleeing sets the over condition too.
  d = duel.fold(duel.initial, [{ next: "strike", seed: seedWhere(0.6, false) }])
  assert.deepEqual(
    duel.available(d.s).map((a) => a.id),
    ["strike", "flee"],
  )
  d = duel.fold(d.s, [{ next: "flee", seed: 0 }])
  assert.ok(duel.over(d.s) && d.events.includes("fled"))
  assert.equal("cap" in duel.rules, false)
})

test("Cond's one new leaf: this turn's events, for lore windows (§19.1) Declared fields are flat paths", () => {
  // ───────── Cond's one new leaf: this turn's events, for lore windows (§19.1) ─────────
  // Declared fields are flat paths; the derived lore counters are nested. A flat field wins when both exist.
  assert.equal(holds({ path: "npc.trust", is: 3 }, { "npc.trust": 3, npc: { trust: 1 } }), true)
  assert.equal(holds({ path: "lore.li.since", op: "gte", value: 2 }, { lore: { li: { since: 2 } } }), true)
  assert.throws(() => holds({ path: "npc.missing", is: 0 }, {}), /unknown state path/)
  assert.equal(holds({ event: "strike:hit" }, {}, ["strike:hit"]), true)
  assert.equal(
    holds({ all: [{ event: "strike:hit" }, { path: "foe", op: "gt", value: 0 }] }, { foe: 20 }, ["strike:miss"]),
    false,
  )
})

test("Chance from a state path: skill drives the odds", () => {
  const skilled = makeCard(
    decodeRules({
      fields: [
        { path: "skill", type: "number", min: 0, max: 1, initial: 1 },
        { path: "wins", type: "int", initial: 0 },
      ],
      actions: [
        { id: "try", text: "try", roll: { path: "skill" }, hit: [{ path: "wins", add: 1 }], miss: [{ event: "miss" }] },
      ],
    }),
  )
  assert.equal(skilled.fold(skilled.initial, [{ next: "try", seed: 7 }]).s.wins, 1) // skill 1 → always hits
  assert.equal(skilled.fold({ skill: 0, wins: 0 }, [{ next: "try", seed: 7 }]).s.wins, 0)
})

test("Readouts: asked after the prose, answered by enum, settled by code; `when` gates the question", () => {
  const bond = makeCard(
    decodeRules({
      fields: [
        { path: "bond", type: "int", min: -30, max: 100, initial: 0 },
        { path: "met", type: "boolean", initial: false },
      ],
      actions: [],
      readouts: [
        {
          id: "warmth",
          text: "how she treated the player",
          options: [
            { id: "cold", text: "cold", do: [{ path: "bond", add: -5 }] },
            { id: "warm", text: "warm", do: [{ path: "bond", add: 4 }] },
          ],
        },
        {
          id: "met",
          text: "did they meet",
          when: { path: "met", is: false },
          options: [
            { id: "no", text: "no", do: [] },
            { id: "yes", text: "yes", do: [{ path: "met", set: true }, { event: "met" }] },
          ],
        },
      ],
    }),
  )
  assert.deepEqual(
    bond.asked(bond.initial).map((q) => q.id),
    ["warmth", "met"],
  )
  const b = bond.settleReadouts(bond.initial, { warmth: "warm", met: "yes" })
  assert.deepEqual([b.s.bond, b.s.met, b.events], [4, true, ["met"]])
  assert.deepEqual(
    bond.asked(b.s).map((q) => q.id),
    ["warmth"],
  ) // answered once, never asked again
  assert.equal(bond.settleReadouts({ bond: -28, met: true }, { warmth: "cold" }).s.bond, -30) // bounds clamp
  assert.throws(() => bond.settleReadouts(bond.initial, { warmth: "hot" }), /not a readout option/)
  assert.ok(Schema.decodeUnknownSync(bond.readoutSchema(b.s)!)({ warmth: "warm" }))
  assert.throws(() => Schema.decodeUnknownSync(bond.readoutSchema(b.s)!)({})) // every asked question is answered
  assert.throws(() => Schema.decodeUnknownSync(bond.readoutSchema(b.s)!)({ warmth: "hot" }))
  assert.equal(tavern.readoutSchema(tavern.initial), undefined) // nothing declared → nothing asked
})

test("Enum fields: a closed set, gated on every set; `when` reads it like any other value", () => {
  const routed = makeCard(
    decodeRules({
      fields: [
        { path: "route", type: "enum", options: ["calm", "blood"], initial: "calm" },
        { path: "heat", type: "int", min: 0, max: 10, initial: 2 },
      ],
      actions: [
        {
          id: "riot",
          text: "riot",
          do: [{ path: "route", set: "blood" }, { path: "heat", add: 5 }, { event: "riot" }],
        },
        { id: "hide", text: "hide", when: { path: "route", is: "blood" }, do: [] },
      ],
    }),
  )
  assert.deepEqual(
    routed.available(routed.initial).map((a) => a.id),
    ["riot"],
  )
  const rr = routed.fold(routed.initial, [{ next: "riot", seed: 0 }])
  assert.deepEqual([rr.s.route, rr.s.heat, rr.events], ["blood", 7, ["riot"]])
  assert.deepEqual(
    routed.available(rr.s).map((a) => a.id),
    ["riot", "hide"],
  )
  assert.throws(() => routed.apply(routed.initial, [{ path: "route", set: "fire" }])) // outside the closed set
  assert.throws(() => routed.apply(routed.initial, [{ path: "heat", set: "hot" }])) // a string on an int
  assert.throws(
    () => makeCard(decodeRules({ fields: [{ path: "r", type: "enum", initial: "x" }], actions: [] })),
    /enum needs options/,
  )
  // A greeting's opening uses the same effect vocabulary; the harness applies it before the first turn (test/loop.test.ts).
  const g = Schema.decodeUnknownSync(Greeting)({ text: "G", do: [{ path: "route", set: "blood" }, { event: "riot" }] })
  assert.deepEqual(routed.apply(routed.initial, g.do!), { s: { route: "blood", heat: 2 }, events: ["riot"] })
  assert.throws(() => Schema.decodeUnknownSync(Greeting)({ text: "G", do: [{ path: "route", go: "blood" }] }))
  assert.deepEqual(decodeCard({ ...full, version: "1.2", source: "hand" }).version, "1.2") // optional metadata, decoded as-is
  assert.throws(
    () =>
      decodeCard({
        ...full,
        fiction: [
          { id: "a", text: "First" },
          { id: "a", text: "Second" },
        ],
      }),
    /fiction\[1\].*duplicate id/,
  )
  const catalogued = decodeCard({ ...full, catalogs: [cg], products: [pics] })
  assert.deepEqual(catalogued.catalogs, [cg])
  assert.deepEqual(catalogued.products, [pics])
  assert.deepEqual(cardView(catalogued).catalogs, [cg])
  assert.throws(() => decodeCard({ ...full, catalogs: [{ id: "cg" }] }))
})

// catalogs: items by id with an optional `when` and variant files; an enum column names one by `catalog`; the card view
// sends them as declared
const cg = {
  id: "cg",
  baseUrl: "https://img/",
  items: [
    { id: "a", variants: ["a1.png"] },
    { id: "b", when: { path: "hp", op: "lt", value: 5 } },
  ],
}

const pics = {
  id: "pics",
  role: "chronicle",
  text: "pics",
  shape: { kind: "table", columns: [{ key: "id", type: "enum", catalog: "cg" }] },
}

test("a card is a YAML file by name: a missing one fails naming the file", async () => {
  await assert.rejects(loadCard("nowhere"), /nowhere\.yaml/)
})

test("What a client draws a field as", () => {
  // What a client draws a field as. Cuts: 0 (when min < 0 < max) and any threshold on the path strictly inside
  // (min, max), sorted and deduplicated; gt / lte on an int turn one above their value. Then the verdict: a scale below
  // zero or with two or more stages, else a gauge, unless `view` says; an enum steps, a one-sided int a value row.
  assert.deepEqual(cuts("hp", 0, 100), [])
  assert.deepEqual(
    cuts("hp", 0, 100, [
      { path: "hp", op: "gt", value: 50 },
      { path: "hp", op: "lte", value: 50 },
    ]),
    [51],
  )
  assert.deepEqual(
    cuts("好感度", -30, 100, [
      {
        all: [
          { path: "好感度", op: "gte", value: -100 },
          { path: "好感度", op: "lt", value: 20 },
        ],
      },
      {
        all: [
          { path: "好感度", op: "gte", value: 20 },
          { path: "好感度", op: "lt", value: 40 },
        ],
      },
      { path: "好感度", op: "gte", value: 90 },
      { not: { path: "好感度", op: "gte", value: 60 } },
      { path: "other", op: "gte", value: 50 },
      undefined,
    ]),
    [0, 20, 40, 60, 90],
  )
  assert.deepEqual(drawn(int({ min: 0, max: 100 })), { as: "gauge", cuts: [] })
  assert.deepEqual(drawn(int({ min: 0, max: 10 }), [{ path: "x", op: "gte", value: 6 }]), { as: "gauge", cuts: [6] })
  assert.deepEqual(
    drawn(int({ min: 0, max: 10 }), [
      { path: "x", op: "lt", value: 3 },
      { path: "x", op: "lt", value: 6 },
    ]),
    { as: "scale", cuts: [3, 6] },
  )
  assert.deepEqual(drawn(int({ min: -30, max: 100 })), { as: "scale", cuts: [0] })
  assert.deepEqual(
    drawn(int({ min: 0, max: 10, view: "gauge" }), [
      { path: "x", op: "lt", value: 3 },
      { path: "x", op: "lt", value: 6 },
    ]),
    { as: "gauge", cuts: [3, 6] },
  )
  assert.deepEqual(drawn(int({ min: 0, max: 100, view: "scale" })), { as: "scale", cuts: [] })
  assert.deepEqual(drawn(int({ min: 0 })), { as: "value" })
  assert.deepEqual(drawn({ path: "m", type: "enum", options: ["a", "b"], initial: "a" }), { as: "steps" })
  assert.throws(() => Schema.decodeUnknownSync(Field)({ path: "x", type: "int", initial: 0, view: "bar" }))
})

const int = (f: Partial<Field>): Field => ({ path: "x", type: "int", initial: 0, ...f })

test("facets (session.ts): what a card is, off its structure", async () => {
  // facets (session.ts): what a card is, off its structure. 竹林 has every mechanism and more than one opening; 伴星 (no rules, no
  // lore) has none, and a note-default card reads as author mode. `tokens` is the head estimate cardView reports too.
  const { tokens: head, ...wuxia } = facets(full)
  assert.deepEqual(wuxia, {
    hasPlayerCharacter: true,
    fields: true,
    actions: true,
    readouts: true,
    lore: true,
    openings: true,
  })
  assert.equal(head, cardView(full, plain).meta.tokens.head)
  const banxing = await loadCard("banxing")
  assert.deepEqual(
    { ...facets(banxing), tokens: 0 },
    {
      hasPlayerCharacter: true,
      fields: false,
      actions: false,
      readouts: false,
      lore: false,
      openings: false,
      tokens: 0,
    },
  )
  assert.equal(facets({ ...banxing, hasPlayerCharacter: false }).hasPlayerCharacter, false)
  assert.equal(
    facets({ ...full, rules: { ...full.rules, fields: [{ ...full.rules.fields[0], hidden: true }] } }).fields,
    false,
  ) // a hidden switch is not state the player sees
})

// A declared band may have no match below its first threshold. Unknown properties are author errors.
test("A declared band may have no match below its first threshold", () => {
  const fields = { "stats.heat": -1, age: 8 }
  const meta = fieldMeta(
    [
      { path: "stats.heat", type: "int", initial: -1, bands: [{ id: "warm", min: 0, label: "Warm" }] },
      { path: "age", type: "int", initial: 8 },
    ],
    fields,
  )
  const state = { fields, meta, derived: { "party.size": 0 }, world: { party: {} } }
  assert.equal(lookup(state, "derived.party.size"), 0)
  assert.equal(lookup(state, "meta.stats.heat.label"), "stats.heat")
  assert.equal(lookup(state, "meta.stats.heat.bandLabel"), undefined)
  assert.equal(holds({ path: "stats.heat", band: "warm" }, state), false)
  assert.equal(lookup(state, "world.party.missing.name"), undefined)
  for (const path of [
    "derived.typo",
    "derived.constructor",
    "meta.missing.band",
    "meta.age.band",
    "meta.age.ratio",
    "meta.age.typo",
    "meta.age.toString",
    "meta.stats.heat.band.label",
  ])
    assert.throws(() => lookup(state, path), /unknown state path/)
})
