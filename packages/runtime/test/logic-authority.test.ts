// A field card.logic owns, inside a story: a player's edit to it is refused, its act writes it, and record in Code Mode
// is refused a commit that writes it.
import { committed, laid } from "../support/perform.ts"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, type FakeReply } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import type { Card } from "../src/card.ts"
import { makeSession } from "../src/session.ts"
import { plain } from "../support/rows.ts"
import { defaultAnswer, readStage } from "../support/script.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"
import { chat } from "./cards/index.ts"

test("a story refuses a player's edit to a field card.logic owns, and its act still writes it", () => {
  const card: Card = {
    ...chat,
    state: {
      schema: {
        type: "object",
        properties: { rolls: { type: "array", items: { type: "integer" }, "x-authority": "logic" } },
        required: ["rolls"],
      },
      initial: { rolls: [] },
    },
    logic: "export function act(state) { return { state: { rolls: [...state.rolls, 6] } } }",
  }
  const S = makeSession({
    card,
    rows: () => plain,
    model: () => fake(() => ({ text: "" })),
    preparePure: bunPreparePure,
  })
  const root = laid(S, { text: "Dice on the table." }).node!
  assert.throws(
    () =>
      committed(
        S.perform({ kind: "setField", node: root.id, patches: [{ op: "replace", path: "/rolls", value: [1] }] }),
      ),
    /rolls.*card\.logic alone/,
  )
  committed(S.perform({ kind: "act", node: root.id, action: { type: "roll" } }))
  assert.deepEqual(S.node(root.id).state, { rolls: [6] })
})

test("record in Code Mode is refused a commit that writes a field card.logic owns, and lands once it leaves it", async () => {
  const card: Card = {
    ...chat,
    state: {
      schema: {
        type: "object",
        properties: {
          gold: { type: "integer", minimum: 0 },
          rolls: { type: "array", items: { type: "integer" }, "x-authority": "logic" },
        },
        required: ["gold", "rolls"],
      },
      initial: { gold: 10, rolls: [] },
    },
    // a normalize puts record in Code Mode when a sandbox is there
    logic: "export function normalize(next) { return next }",
  }
  const commits: string[] = []
  const model = fake((o): FakeReply => {
    // record's Code Mode loop is the call that holds run_code
    if (!o.tools?.some((t) => t.type === "function" && t.name === "run_code")) {
      const doc = readStage(o)
      return doc.phase === "narrate" ? { text: "She pays." } : defaultAnswer(doc)
    }
    commits.push(JSON.stringify(o.prompt.filter((m) => m.role === "tool")))
    const rolls = commits.length === 1 ? "[6]" : "state.rolls"
    const code = `const state = structuredClone(host.state.get()); return { kind: "commit", value: { state: { ...state, gold: 5, rolls: ${rolls} } } }`
    return { text: "", toolCalls: [{ name: "run_code", input: { code } }] }
  })
  const S = makeSession({
    card,
    rows: () => plain,
    model: () => model,
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
  })
  const root = laid(S, { text: "The tavern." }).node!
  await Effect.runPromise(
    Stream.runDrain(S.perform({ kind: "advance", parent: root.id, input: { text: "Pay five gold." } })),
  )
  assert.equal(commits.length, 2)
  assert.match(commits[1], /rolls.*card\.logic alone/)
  assert.deepEqual(S.node(S.log.head!).state, { gold: 5, rolls: [] })
})
