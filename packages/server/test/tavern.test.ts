import { test } from "vite-plus/test"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
// The composition root (src/tavern.ts): a first run's seeding only on an empty install. No card is bound, so nothing is
// greeted on the server (the card page picks the opening).
import assert from "node:assert/strict"
import { open } from "../src/data.ts"
import { tavern } from "../src/tavern.ts"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"

test("a fresh library takes its secrets and providers from the environment", () => {
  // empty install: the key is the vault's one secret, its provider has Haiku and Sonnet, Haiku on every work
  const empty = open(":memory:")
  const fresh = tavern({
    data: empty,
    seed: { key: "sk-ant-api-x" },
  })

  assert.deepEqual(
    fresh.data.secrets.list().map((s) => [s.id, s.type, s.value]),
    [["anthropic", "api_key", "sk-ant-api-x"]],
  )
  assert.deepEqual(
    fresh.data.providers.list().flatMap((p) => p.models.map((m) => `${p.id}/${m.id}`)),
    ["anthropic/claude-haiku-5-5", "anthropic/claude-sonnet-5-5"],
  )
  // every work a language model does is given it outright, and the two decisions nothing
  const model = { provider: ProviderId.make("anthropic"), model: ModelId.make("claude-haiku-5-5") }
  const set = fresh.lib.agents.list().flatMap(({ definition, delta }) => {
    // the companions wait for the player to set one up
    if (definition.id.startsWith("companion:")) return assert.deepEqual(delta, {}) ?? []
    assert.deepEqual(delta, onWorks(definition.id, { model }))
    return Object.keys(delta.works!)
  })
  assert.equal(set.length, 14)
  assert.ok(!set.includes("cue") && !set.includes("judge"))
  assert.deepEqual(fresh.lib.stories.list(), []) // and no story made for it
  assert.deepEqual(fresh.lib.cards.list(), []) // nor a card: the program comes with none
})

test("a provider already there: nothing seeded", () => {
  const data = open(":memory:")
  const own = {
    id: ProviderId.make("mine"),
    name: "Mine",
    enabled: true,
    defaultFormat: "anthropic" as const,
    endpoints: {},
    models: [],
  }
  data.providers.put(own)
  tavern({ data, seed: { key: "sk-ant-api-x" } })
  assert.deepEqual([data.providers.list(), data.secrets.list(), data.agents.read("builtin:narrator")], [[own], [], {}])
})
