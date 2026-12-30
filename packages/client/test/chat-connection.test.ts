// What keeps an incident from starting its own analysis (src/chat-connection.ts): no model to ask, a connection that is
// not whole, or the very connection that just refused the story outright. A request the upstream read and turned down
// says nothing against the next one.
import assert from "node:assert/strict"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { IncidentEvidence } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { test } from "vite-plus/test"
import { AUTHOR, NARRATOR } from "../src/agents.ts"
import { blockedBy, inheritedHere } from "../src/chat-connection.ts"
import { rolesOn, running } from "./fixtures.ts"

const [relay, other] = [ProviderId.make("relay"), ProviderId.make("other")]
const model = ModelId.make("m")
const entry = (id: ProviderId, over: Partial<Provider> = {}): Provider => ({
  id,
  name: id,
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://relay.example/v1" } },
  secret: SecretId.make("key"),
  models: [{ id: model }],
  ...over,
})
const pair = { provider: relay, model }
const main = rolesOn({ [AUTHOR]: running(pair, "chat") })
const at = (provider: ProviderId, upstream?: object) =>
  ({ route: { provider }, request: { ...(upstream && { upstream }) } }) as unknown as IncidentEvidence
const providers = { at: "providers", id: relay }
const agent = { mode: "agent" } as const

test("without a model that exists, the model is what to choose: Playground's own, and Agent's or the author's", () => {
  const everyone = rolesOn({ [NARRATOR]: running(pair, "narrate", "polish"), [AUTHOR]: running(pair, "review") })
  for (const settings of [{}, { mode: "playground" }, { mode: "agent" }] as const)
    assert.deepEqual(blockedBy(settings, everyone, [entry(relay)]), { at: "model" }, JSON.stringify(settings))
  assert.equal(blockedBy({ model: pair }, rolesOn(), [entry(relay)]), undefined)
  assert.equal(blockedBy({ mode: "agent" }, main, [entry(relay)]), undefined)
  const gone = { provider: relay, model: ModelId.make("gone") }
  assert.deepEqual(blockedBy({ mode: "agent", model: gone }, main, [entry(relay)]), { at: "model" })
})

test("a connection switched off, without a key or without an address is the provider's to mend", () => {
  assert.equal(blockedBy(agent, main, [entry(relay)]), undefined)
  for (const over of [
    { enabled: false },
    { secret: undefined },
    { endpoints: { "openai-compatible": { url: " " } } },
  ] as Partial<Provider>[])
    assert.deepEqual(blockedBy(agent, main, [entry(relay, over)]), providers, JSON.stringify(over))
})

test("a connection that refused the story outright is not asked again; one that answered is", () => {
  const under = (upstream: object) => blockedBy(agent, main, [entry(relay)], at(relay, upstream))
  assert.deepEqual(under({ code: "upstream", status: 401, message: "bad key" }), providers)
  assert.deepEqual(under({ code: "upstream", message: "socket closed" }), providers)
  for (const status of [400, 429, 500]) assert.equal(under({ code: "upstream", status, message: "" }), undefined)
})

test("Playground inherits nothing from any role; Agent runs on the author's chat task, as hard as that is set to", () => {
  const listed = (effort?: "low") => [entry(relay, { models: [{ id: model, ...(effort && { effort }) }] })]
  const chat = (effort?: "max") => ({
    works: { chat: { model: pair, ...(effort && { effort }) }, review: { effort: "high" as const } },
  })
  const roles = rolesOn({ [NARRATOR]: { works: { narrate: { model: pair, effort: "high" } } }, [AUTHOR]: chat("max") })
  assert.deepEqual(inheritedHere({}, roles, listed("low")), { model: null })
  assert.deepEqual(inheritedHere(agent, roles, listed("low")), { model: pair, effort: "max" })
  assert.deepEqual(inheritedHere(agent, rolesOn({ [AUTHOR]: chat() }), listed("low")), { model: pair, effort: "low" })
  assert.deepEqual(inheritedHere(agent, rolesOn({ [NARRATOR]: running(pair, "narrate") }), listed("low")), {
    model: null,
  })
})

test("the conversation's own model answers for itself, whatever another connection did", () => {
  const settings = { model: { provider: other, model } }
  const refused = at(relay, { code: "upstream", status: 401, message: "bad key" })
  assert.equal(blockedBy(settings, main, [entry(relay), entry(other)], refused), undefined)
})
