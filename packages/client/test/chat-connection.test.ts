// What keeps an incident from starting its own analysis (src/chat-connection.ts): no model to ask, a connection that is
// not whole, or the very connection that just refused the story outright. A request the upstream read and turned down
// says nothing against the next one.
import assert from "node:assert/strict"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { IncidentEvidence } from "@effect-tavern/runtime/src/catalog/evidence.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { test } from "vite-plus/test"
import { blockedBy } from "../src/chat-connection.ts"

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
const main = { default: { provider: relay, model } }
const at = (provider: ProviderId, upstream?: object) =>
  ({ route: { provider }, request: { ...(upstream && { upstream }) } }) as unknown as IncidentEvidence
const providers = { at: "providers", provider: relay }

test("without a model that exists, the main model is what is missing", () => {
  assert.deepEqual(blockedBy({}, {}, [entry(relay)]), { at: "routing" })
  assert.deepEqual(blockedBy({}, { default: { provider: relay, model: ModelId.make("gone") } }, [entry(relay)]), {
    at: "routing",
  })
})

test("a connection switched off, without a key or without an address is the provider's to mend", () => {
  assert.equal(blockedBy({}, main, [entry(relay)]), undefined)
  for (const over of [
    { enabled: false },
    { secret: undefined },
    { endpoints: { "openai-compatible": { url: " " } } },
  ] as Partial<Provider>[])
    assert.deepEqual(blockedBy({}, main, [entry(relay, over)]), providers, JSON.stringify(over))
})

test("a connection that refused the story outright is not asked again; one that answered is", () => {
  const under = (upstream: object) => blockedBy({}, main, [entry(relay)], at(relay, upstream))
  assert.deepEqual(under({ code: "upstream", status: 401, message: "bad key" }), providers)
  assert.deepEqual(under({ code: "upstream", message: "socket closed" }), providers)
  for (const status of [400, 429, 500]) assert.equal(under({ code: "upstream", status, message: "" }), undefined)
})

test("the conversation's own model answers for itself, whatever another connection did", () => {
  const settings = { model: { provider: other, model } }
  const refused = at(relay, { code: "upstream", status: 401, message: "bad key" })
  assert.equal(blockedBy(settings, main, [entry(relay), entry(other)], refused), undefined)
})
