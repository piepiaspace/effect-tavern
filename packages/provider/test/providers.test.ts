import { test } from "vite-plus/test"
import { ModelId, ProviderId, SecretId } from "../src/ids.ts"
// A provider's model flattens into a Connection: the model's format over the provider's, that format's endpoint (exact
// prefix kept, a bare origin left to the format's default path), the secret as the credential; what is missing or off
// fails naming the provider. The hint never shows a short key.
import assert from "node:assert/strict"
import { connection, ConnectionError, hint, type ConnectionCode, type Provider, type Secret } from "../src/providers.ts"

const key: Secret = { id: SecretId.make("s"), name: "K", type: "auth_token", value: "tok-0123456789abcdef" }
const p: Provider = {
  id: ProviderId.make("relay"),
  name: "Relay",
  enabled: true,
  defaultFormat: "anthropic",
  endpoints: {
    anthropic: { url: "https://relay.example" },
    "openai-compatible": { url: "https://relay.example/openai", exactPrefix: true },
  },
  secret: SecretId.make("s"),
  cacheTtl: "1h",
  proxy: false,
  models: [],
}
const base = connection(p, { id: ModelId.make("claude") }, key)
test("a provider and a model make one connection", () => {
  assert.deepEqual(base, {
    id: "relay/claude",
    format: "anthropic",
    endpoint: { url: "https://relay.example", resolution: "format-default" },
    credential: { type: "auth_token", token: key.value },
    model: "claude",
    cacheTtl: "1h",
    proxy: false,
  })
  const over = connection(
    p,
    { id: ModelId.make("gpt"), format: "openai-compatible", capabilities: { prefill: false } },
    key,
  )
  assert.deepEqual(
    [over.format, over.endpoint, over.capabilities],
    ["openai-compatible", { url: "https://relay.example/openai", resolution: "exact-prefix" }, { prefill: false }],
  )
})

test('exactPrefix off is "infer", never "format-default": a URL with a path is taken as its prefix, not refused', () => {
  const pathed = { ...p, endpoints: { anthropic: { url: "https://relay.example/claude/" } } }
  assert.deepEqual(connection(pathed, { id: ModelId.make("c") }, key).endpoint, {
    url: "https://relay.example/claude",
    resolution: "exact-prefix",
  })
  assert.throws(
    () => connection({ ...p, enabled: false }, { id: ModelId.make("x") }, key),
    coded("provider-disabled", /provider "Relay": disabled/),
  )
  assert.throws(
    () => connection(p, { id: ModelId.make("x"), format: "gemini" }, key),
    coded("provider-no-endpoint", /provider "Relay": no gemini endpoint/),
  )
  assert.throws(
    () => connection(p, { id: ModelId.make("x") }, undefined),
    coded("provider-no-key", /provider "Relay": no key/),
  )
  assert.throws(
    () => connection({ ...p, endpoints: { anthropic: { url: "ftp://x" } } }, { id: ModelId.make("x") }, key),
    coded("url-scheme", /provider "Relay": .*http/),
  )
  assert.equal(hint("sk-ant-api03-abcdefgh3210"), "sk-ant****3210")
  assert.equal(hint("short-key"), "****")
})

// each refusal names the provider in its message and carries the code a client words it by; a URL's survives the wrap
const coded = (code: ConnectionCode, message: RegExp) => (e: unknown) =>
  e instanceof ConnectionError && e.code === code && message.test(e.message)
