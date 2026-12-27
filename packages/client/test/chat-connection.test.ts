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
import { rolesOn } from "./fixtures.ts"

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
const main = rolesOn({ [NARRATOR]: { model: { provider: relay, model } } })
const at = (provider: ProviderId, upstream?: object) =>
  ({ route: { provider }, request: { ...(upstream && { upstream }) } }) as unknown as IncidentEvidence
const providers = { at: "providers", id: relay }

test("without a model that exists, the role the chat speaks as is where one is chosen", () => {
  assert.deepEqual(blockedBy({}, rolesOn(), [entry(relay)]), { at: "agents", id: NARRATOR })
  assert.deepEqual(blockedBy({ mode: "agent" }, rolesOn(), [entry(relay)]), { at: "agents", id: AUTHOR })
  const gone = rolesOn({ [NARRATOR]: { model: { provider: relay, model: ModelId.make("gone") } } })
  assert.deepEqual(blockedBy({}, gone, [entry(relay)]), { at: "agents", id: NARRATOR })
  // an Agent chat runs on the author's own model, whatever the narrator's is
  const own = rolesOn({ [AUTHOR]: { model: { provider: relay, model } } })
  assert.equal(blockedBy({ mode: "agent" }, own, [entry(relay)]), undefined)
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

test("Playground borrows the narrator's model at that model's own effort; Agent thinks as hard as Author is set to", () => {
  const pair = { provider: relay, model }
  const roles = rolesOn({ [NARRATOR]: { model: pair, effort: "high" }, [AUTHOR]: { effort: "max" } })
  const listed = (effort?: "low") => [entry(relay, { models: [{ id: model, ...(effort && { effort }) }] })]
  assert.deepEqual(inheritedHere({}, roles, listed("low")), { model: pair, effort: "low" })
  assert.deepEqual(inheritedHere({}, roles, listed()), { model: pair })
  assert.deepEqual(inheritedHere({ mode: "agent" }, roles, listed("low")), { model: pair, effort: "max" })
})

test("the conversation's own model answers for itself, whatever another connection did", () => {
  const settings = { model: { provider: other, model } }
  const refused = at(relay, { code: "upstream", status: 401, message: "bad key" })
  assert.equal(blockedBy(settings, main, [entry(relay), entry(other)], refused), undefined)
})
