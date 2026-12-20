import { committed, laid } from "../support/perform.ts"
import { fake } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { describe, it } from "vite-plus/test"
import type { Card } from "../src/card.ts"
import { CardId } from "../src/ids.ts"
import { makeSession } from "../src/session.ts"
import { plain } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { playScenario } from "../support/scenario.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const shopCard: Card = {
  id: CardId.make("shop-mechanics"),
  title: "酒馆商店",
  fiction: [{ id: "base", text: "柜台后摆着一排药水与骰盅。" }],
  greetings: [{ text: "老板擦着酒杯看你。" }],
  lore: [],
  guard: [],
  state: {
    schema: {
      type: "object",
      properties: {
        gold: { type: "integer", minimum: 0, maximum: 999 },
        potions: { type: "integer", minimum: 0, maximum: 99 },
        rolls: { type: "array", items: { type: "integer", minimum: 1, maximum: 6 }, "x-hidden": true },
      },
      required: ["gold", "potions", "rolls"],
    },
    initial: { gold: 20, potions: 0, rolls: [] },
  },
  logic: `
    export function normalize(next) {
      return { ...next, gold: Math.max(0, next.gold) }
    }
    export function derive(state) {
      return { canBuy: state.gold >= 5 }
    }
    export function act(state, action, env) {
      if (action.type === "buy_potion") {
        if (state.gold < 5) throw new Error("not enough gold")
        return {
          state: { ...state, gold: state.gold - 5, potions: state.potions + 1 },
          events: ["bought_potion"],
        }
      }
      if (action.type === "roll") {
        const die = Math.floor(env.random() * 6) + 1
        return { state: { ...state, rolls: [...state.rolls, die] } }
      }
      if (action.type === "illegal_negative") {
        return { state: { ...state, potions: -5 } }
      }
      return { state }
    }
  `,
}

describe("Tier 2 card.logic.act deterministic mechanics loop", () => {
  it("executes act synchronously (<2ms), updates x-hidden state, advances deterministic random seed, and rolls back on branch checkout", async () => {
    const model = fake((o) => {
      const doc = readStage(o)
      if (doc.phase === "narrate") return { text: "你把药水收进背包。" }
      return defaultAnswer(doc)
    })
    const S = makeSession({ card: shopCard, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const root = laid(S, shopCard.greetings[0]).node!

    // Consecutive acts via `perform`
    await Effect.runPromise(Stream.runDrain(S.perform({ kind: "act", node: root.id, action: { type: "buy_potion" } })))
    await Effect.runPromise(Stream.runDrain(S.perform({ kind: "act", node: root.id, action: { type: "roll" } })))
    await Effect.runPromise(Stream.runDrain(S.perform({ kind: "act", node: root.id, action: { type: "roll" } })))

    const afterRoot = S.node(root.id)
    const state = afterRoot.state as { gold: number; potions: number; rolls: number[] }
    assert.equal(state.gold, 15)
    assert.equal(state.potions, 1)
    assert.equal(state.rolls.length, 2)
    assert.ok(afterRoot.events.includes("bought_potion"))
    assert.equal(afterRoot.derived.canBuy, true)

    // Invalid state output is rejected cleanly without mutating the node.
    assert.throws(() => committed(S.perform({ kind: "act", node: root.id, action: { type: "illegal_negative" } })))
    assert.equal((S.node(root.id).state as { potions: number }).potions, 1)

    // Deterministic reproducibility: a fresh session running the same sequence produces the exact same rolls.
    const S2 = makeSession({ card: shopCard, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const root2 = laid(S2, shopCard.greetings[0]).node!
    committed(S2.perform({ kind: "act", node: root2.id, action: { type: "buy_potion" } }))
    committed(S2.perform({ kind: "act", node: root2.id, action: { type: "roll" } }))
    committed(S2.perform({ kind: "act", node: root2.id, action: { type: "roll" } }))
    assert.deepEqual((S2.node(root2.id).state as { rolls: number[] }).rolls, state.rolls)

    // Branch isolation: buy on child turn 1, checkout back to root -> state aligns atomically.
    const turn1Events: unknown[] = []
    await Effect.runPromise(
      Stream.runForEach(S.perform({ kind: "advance", parent: root.id, input: { text: "继续。" } }), (e) =>
        Effect.sync(() => turn1Events.push(e)),
      ),
    )
    const childId = S.log.head!
    committed(S.perform({ kind: "act", node: childId, action: { type: "buy_potion" } }))
    assert.equal((S.node(childId).state as { gold: number }).gold, 10)
    committed(S.perform({ kind: "checkout", node: root.id }))
    assert.equal((S.node(root.id).state as { gold: number }).gold, 15)

    // Non-head node is rejected without mutating history or descendants.
    committed(S.perform({ kind: "checkout", node: childId }))
    assert.throws(
      () => committed(S.perform({ kind: "act", node: root.id, action: { type: "buy_potion" } })),
      /active branch head/,
    )
    assert.equal((S.node(root.id).state as { gold: number }).gold, 15)
    assert.equal((S.node(childId).state as { gold: number }).gold, 10)
  })

  it("supports headless act steps interleaved with narrate steps in tavern card test scenarios", async () => {
    const { results } = await playScenario(shopCard, {
      greeting: 0,
      steps: [
        { act: { type: "buy_potion" }, expect: { state: { gold: 15, potions: 1 }, events: ["bought_potion"] } },
        { act: { type: "buy_potion" }, expect: { state: { gold: 10, potions: 2 } } },
        {
          text: "拿好药水走出酒馆。",
          replies: { record: [{ state: { gold: 10, potions: 2 } }] },
          expect: { state: { gold: 10, potions: 2 } },
        },
      ],
    })
    assert.equal(results.length, 3)
  })

  it("advances deterministic random seed even across 0-patch acts and evaluates card.over", () => {
    const diceCard: Card = {
      ...shopCard,
      id: CardId.make("dice-zero-patch"),
      over: { event: "jackpot" },
      logic: `
        export function act(state, action, env) {
          if (action.type === "miss_or_hit") {
            const roll = Math.floor(env.random() * 1000)
            return { state, events: ["roll:" + roll] }
          }
          if (action.type === "win") {
            return { state, events: ["jackpot"] }
          }
          return { state }
        }
      `,
    }
    const model = fake(() => ({ text: "" }))
    const S = makeSession({ card: diceCard, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const root = laid(S, diceCard.greetings[0]).node!
    committed(S.perform({ kind: "act", node: root.id, action: { type: "miss_or_hit" } }))
    committed(S.perform({ kind: "act", node: root.id, action: { type: "miss_or_hit" } }))
    committed(S.perform({ kind: "act", node: root.id, action: { type: "miss_or_hit" } }))
    const rolls = S.node(root.id).events.filter((e) => e.startsWith("roll:"))
    assert.equal(rolls.length, 3)
    assert.ok(new Set(rolls).size > 1, `expected distinct rolls across 0-patch acts, got ${JSON.stringify(rolls)}`)

    committed(S.perform({ kind: "act", node: root.id, action: { type: "win" } }))
    assert.equal(S.node(root.id).turn.over, "rule")
    assert.ok(S.timelineNode(root.id).events?.includes("jackpot"))
  })

  it("recovers from card.over when logic.act restores state and validates its result strictly", () => {
    const hpCard: Card = {
      id: CardId.make("hp-recovery"),
      title: "HP Recovery",
      fiction: [{ id: "base", text: "Arena." }],
      greetings: [{ text: "Start." }],
      lore: [],
      guard: [],
      over: { path: "/hp", op: "lte", value: 0 },
      state: {
        schema: {
          type: "object",
          properties: {
            hp: { type: "integer", minimum: 0, maximum: 10 },
          },
          required: ["hp"],
        },
        initial: { hp: 5 },
      },
      logic: `
        export function act(state, action) {
          if (action.type === "ko") return { state: { hp: 0 } }
          if (action.type === "revive") return { state: { hp: 1 } }
          if (action.type === "bare") return { hp: 3 }
          if (action.type === "bad_events") return { state: { hp: 2 }, events: [123] }
          return { state }
        }
      `,
    }
    const model = fake(() => ({ text: "" }))
    const S = makeSession({ card: hpCard, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const root = laid(S, hpCard.greetings[0]).node!

    committed(S.perform({ kind: "act", node: root.id, action: { type: "ko" } }))
    assert.equal(S.node(root.id).turn.over, "rule")

    committed(S.perform({ kind: "act", node: root.id, action: { type: "revive" } }))
    assert.equal(S.node(root.id).turn.over, undefined)
    assert.equal((S.node(root.id).state as { hp: number }).hp, 1)

    assert.throws(
      () => committed(S.perform({ kind: "act", node: root.id, action: { type: "bare" } })),
      /act\(state, action, \{ random \}\).*\{ state, events\?: string\[\], narrative\?: string \| string\[\] \}/,
    )
    assert.throws(
      () => committed(S.perform({ kind: "act", node: root.id, action: { type: "bad_events" } })),
      /array of strings/,
    )
  })

  it("handles dynamic state records containing a 'state' key without ambiguity", () => {
    const dictCard: Card = {
      id: CardId.make("state-key-dict"),
      title: "Dict",
      fiction: [{ id: "base", text: "Dict." }],
      greetings: [{ text: "Start." }],
      lore: [],
      guard: [],
      state: {
        schema: {
          type: "object",
          additionalProperties: { type: "integer" },
        },
        initial: { state: 1 },
      },
      logic: `
        export function act(s) {
          return { state: { ...s, state: (s.state ?? 0) + 1 } }
        }
      `,
    }
    const model = fake(() => ({ text: "" }))
    const S = makeSession({ card: dictCard, rows: () => plain, model: () => model, preparePure: bunPreparePure })
    const root = laid(S, dictCard.greetings[0]).node!
    committed(S.perform({ kind: "act", node: root.id, action: { type: "inc" } }))
    assert.deepEqual(S.node(root.id).state, { state: 2 })
  })
})
