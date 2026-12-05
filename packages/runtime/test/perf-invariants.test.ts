import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { tokens } from "../src/tokens.ts"
import { canonicalJson } from "../src/canonical-json.ts"
import { assemble, prepareCard } from "../src/assembly.ts"
import { derivedFor, makeTurnMemoCore } from "../src/derived.ts"
import { makeSession } from "../src/session.ts"
import { CardId, NodeId, PackId, PersonaId } from "../src/ids.ts"
import type { Beat } from "../src/card.ts"
import type { Turn as TurnOf } from "../src/journal.ts"
import type { Layer, Local, Rows } from "../src/layer.ts"
import { full } from "./cards/index.ts"

const LEGACY_CJK = /\p{Script=Han}|[　-〿＀-￯]/u
const legacyTokens = (text: string): number => {
  let n = 0
  for (const ch of text) n += LEGACY_CJK.test(ch) ? 1.25 : 0.3
  return Math.round(n)
}

test("tokens() matches Unicode Script=Han + CJK punctuation/fullwidth regex across BMP, extensions, and surrogates", () => {
  const samples = [
    "",
    "Hello, world! 12345",
    "中文测试，全角！？　「引号」",
    // CJK Extension A, B, C, D, E, F, G, H, I + Compatibility Ideographs + Kangxi Radicals + Ideographic symbols
    "\u2E80\u2E99\u2E9A\u2E9B\u2EF3\u2F00\u2FD5\u3000\u303F\u3400\u4DBF\u4E00\u9FFF\uF900\uFA6D\uFA6E\uFA70\uFAD9\uFF00\uFFEF",
    "\u{16FE2}\u{16FE3}\u{16FF0}\u{16FF6}\u{20000}\u{2A6DF}\u{2A700}\u{2B81D}\u{2B820}\u{2CEAD}\u{2CEB0}\u{2EBE0}\u{2EBF0}\u{2EE5D}\u{2F800}\u{2FA1D}\u{30000}\u{3134A}\u{31350}\u{33479}",
    // Emoji surrogate pairs & lone surrogates
    "👩‍👧‍👦 🚀 漢字 mixed \uD800 lone \uDFFF end",
  ]
  for (const s of samples) assert.equal(tokens(s), legacyTokens(s), JSON.stringify(s))

  // Exhaustive single-codepoint check across all Unicode scalar values
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue
    const ch = String.fromCodePoint(cp)
    assert.equal(tokens(ch), legacyTokens(ch), `U+${cp.toString(16).toUpperCase()}`)
  }
})

test("canonicalJson() matches JSON.stringify/parse sorted output for edge cases", () => {
  // eslint-disable-next-line no-sparse-arrays
  const sparse: unknown[] = [1, , 3]
  const withToJson = { b: new Date(0), a: { toJSON: () => ({ y: 2, x: 1, z: undefined }) } }
  const cases: unknown[] = [
    null,
    true,
    false,
    0,
    -0,
    42.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    'hello\n"world"中文',
    { z: 1, a: undefined, m: () => {}, b: [undefined, () => {}, 2, null] },
    sparse,
    withToJson,
    { boxed: [new Number(7), new String("hi"), new Boolean(false)] },
  ]
  for (const value of cases) {
    const parsed = JSON.parse(JSON.stringify(value))
    const expected = JSON.stringify(parsed, (_, v) =>
      v && typeof v === "object" && !Array.isArray(v)
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, v[k]]),
          )
        : v,
    )
    assert.equal(canonicalJson(value), expected)
  }
  assert.throws(() => canonicalJson(undefined), TypeError)
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => canonicalJson(cyclic), TypeError)
})

test("session assembly cache reuses identical inputs and invalidates on prepared, pack, local, or persona change", () => {
  let prepared = prepareCard(full, 0)
  let pack: Layer | undefined = { id: PackId.make("p1"), name: "Pack 1" }
  let local: Local | undefined = { id: "l1", name: "Local 1", card: CardId.make(full.id) }
  let persona: Rows["persona"] = { id: PersonaId.make("u1"), name: "Player", text: "One" }

  const S = makeSession({
    card: () => prepared,
    rows: () => ({ pack, local, persona }),
    model: () => {
      throw new Error("unused")
    },
  })

  const a0 = S.assembly()
  assert.equal(S.assembly(), a0)

  prepared = prepareCard({ ...full, title: "Updated" }, 0)
  const a1 = S.assembly()
  assert.notEqual(a1, a0)
  assert.equal(S.assembly(), a1)

  pack = { id: PackId.make("p2"), name: "Pack 2" }
  const a2 = S.assembly()
  assert.notEqual(a2, a1)
  assert.equal(S.assembly(), a2)

  local = { id: "l1", name: "Local 2", card: CardId.make(full.id) }
  const a3 = S.assembly()
  assert.notEqual(a3, a2)
  assert.equal(S.assembly(), a3)

  persona = { id: PersonaId.make("u2"), name: "Player 2", text: "Two" }
  const a4 = S.assembly()
  assert.notEqual(a4, a3)
  assert.equal(S.assembly(), a4)
})

test("derived incremental gated() stays accurate across multi-turn paths, amendments, and lore edits", () => {
  type Turn = TurnOf<Beat>
  let nextId = 0
  const mkTurn = (parent: NodeId | null, patch: Partial<Turn> = {}): Turn => ({
    id: NodeId.make(nextId++),
    parent,
    input: { text: "go" },
    read: [],
    deliveries: [],
    opportunities: [],
    beats: [],
    answers: {},
    changes: [],
    end: "end",
    brief: { must: [], may: [] },
    reply: [{ type: "text", text: "ok" }],
    fired: [],
    violated: [],
    products: {},
    ...patch,
  })

  const core = makeTurnMemoCore()
  const policy = () => ({ budget: 1000, keep: 2, block: 2 })
  const A1 = assemble(prepareCard(full, 0), {})
  const D1 = derivedFor(core, A1, policy)

  const t0 = mkTurn(null, {
    answers: { warmth: "warm" },
    read: [
      { id: "li", layer: 1 },
      { id: "li", layer: 2 },
    ],
  })
  const t1 = mkTurn(t0.id, { answers: { warmth: "warm" } })
  const t2 = mkTurn(t1.id, { answers: { warmth: "cold" } })
  const path = [t0, t1, t2]

  // Warm cache on full path and prefix
  assert.deepEqual(D1.at([t0]).gated().lore.li, { since: 1, shown: 1, floor: 1 })
  assert.deepEqual(D1.at(path).gated().lore.li, { since: 3, shown: 1, floor: 2 })
  // Extra disclosure in current turn counts as since=0, shown+1
  assert.deepEqual(D1.at(path).gated([{ id: "li", layer: 2 }]).lore.li, { since: 0, shown: 2, floor: 2 })

  // Amending an ancestor turn invalidates descendant gate prefix
  const t1Cold = { ...t1, answers: { warmth: "cold" } }
  assert.deepEqual(D1.at([t0, t1Cold, t2]).gated().lore.li, { since: 3, shown: 1, floor: 1 })

  // Editing lore on the card invalidates gate table even with the same mechanicsKey
  const editedCard = {
    ...full,
    lore: full.lore.map((e) =>
      e.id === "li" ? { ...e, unlock: [{ all: [] }, { path: "bond", op: "gte" as const, value: 99 }] } : e,
    ),
  }
  const A2 = assemble(prepareCard(editedCard, 0), {})
  const D2 = derivedFor(core, A2, policy)
  assert.equal(A2.mechanicsKey, A1.mechanicsKey)
  assert.deepEqual(D2.at(path).gated().lore.li, { since: 3, shown: 1, floor: 1 })
})

test("derived gated() and lore.counters() preserve own-property lookup for __proto__ lore ID", () => {
  const card = {
    ...full,
    lore: [
      {
        id: "__proto__",
        title: "Proto",
        layers: ["layer 1"],
        unlock: [{ all: [] }],
      },
    ],
  }
  const A = assemble(prepareCard(card, 0), {})
  const D = derivedFor(makeTurnMemoCore(), A, () => ({ budget: 1000, keep: 2, block: 2 }))
  const gated = D.at([]).gated()
  assert.equal(Object.hasOwn(gated.lore, "__proto__"), true)
  assert.deepEqual(gated.lore["__proto__"], { since: Infinity, shown: 0, floor: 1 })
})

test("session.assembly() hits cache when rows() returns fresh JSON-cloned objects", () => {
  const prepared = prepareCard(full, 0)
  const session = makeSession({
    card: () => prepared,
    rows: () => ({
      pack: JSON.parse(JSON.stringify({ id: PackId.make("starter"), name: "Starter" })),
      local: JSON.parse(JSON.stringify({ id: "local", name: "t", card: CardId.make(full.id) })),
      persona: JSON.parse(JSON.stringify({ id: PersonaId.make("p"), name: "P", text: "hi" })),
    }),
    model: () => {
      throw new Error("unused")
    },
  })
  const first = session.assembly()
  const second = session.assembly()
  assert.strictEqual(second, first)
})
