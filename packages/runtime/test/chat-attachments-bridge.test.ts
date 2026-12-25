import { it } from "@effect/vitest"
import { fake, type FakeCall, type Model } from "@effect-tavern/provider"
import { Context, Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { makeChatSession } from "../src/chat-session.ts"
import { createChatStore } from "../src/chat-store.ts"
import { catalog } from "../src/catalog/registry.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { hashUtf8 } from "../src/storage.ts"
import { CodeSandbox } from "../src/capabilities/env.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"

it.effect("an agent can read a pending turn attachment and unroll it, while a sibling cannot", () =>
  Effect.gen(function* () {
    const card = JSON.stringify({
      spec: "chara_card_v2",
      data: { name: "旅人", first_mes: "你好", description: "x".repeat(20_000) },
    })
    const hash = hashUtf8(card)
    const asked: FakeCall[] = []
    let request = 0
    const model: Model = {
      ...fake((call) => {
        asked.push(call)
        request++
        if (request === 1)
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  script: `const l = await host.attachments.list({}); const a = await host.attachments.read({ hash: "${hash}" }); const c = await host.cards.unroll({ hash: "${hash}", paths: ["/data/first_mes"] }); return { count: l.attachments.length, name: JSON.parse(a.text).data.name, text: c.blocks[0].text }`,
                },
                id: "bridge",
              },
            ],
          }
        if (request === 3)
          return {
            text: "",
            toolCalls: [
              {
                name: "code_run",
                input: {
                  script: `try { await host.attachments.read({ hash: "${hash}" }); return "unexpected" } catch (e) { return e.code }`,
                },
                id: "sibling-read",
              },
            ],
          }
        return { text: "done" }
      }),
    }
    const store = createChatStore({ log: { nodes: [], head: null }, bodies: {}, settings: { mode: "agent" } })
    const session = makeChatSession({
      store,
      models: { resolve: () => ({ pair: { provider: ProviderId.make("p"), model: ModelId.make("m") }, model }) },
      catalog: {
        ops: catalog,
        ports: {},
        services: Context.make(CodeSandbox, {
          preparePure: bunPreparePure,
          runCodeMode: bunRunCodeModeEffect,
        }) as Context.Context<unknown>,
      },
    })
    yield* Stream.runDrain(
      session.perform({
        kind: "send",
        input: {
          text: "Read this card",
          attachments: [{ name: "card.json", mediaType: "application/json", text: card }],
        },
      }),
    )
    const wire = asked[0].prompt
      .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
      .join("\n")
    assert.ok(wire.includes(`hash=\\"${hash}\\" omitted=\\"true\\" read_with=\\"read_output\\"`))
    assert.doesNotMatch(wire, /"description":"x{100}/)
    const first = Log.get(session.log, NodeId.make(0))
    assert.ok(JSON.stringify(first.steps).includes("你好"))
    assert.ok(JSON.stringify(first.steps).includes('"count":1'))

    yield* Stream.runDrain(session.perform({ kind: "send", parent: null, input: { text: "New branch" } }))
    const sibling = Log.get(session.log, NodeId.make(1))
    assert.equal(sibling.parent, null)
    assert.match(JSON.stringify(sibling.steps), /rejected/)
  }),
)
