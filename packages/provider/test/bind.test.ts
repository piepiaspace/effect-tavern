import { test } from "vite-plus/test"
import { ModelId, ProviderId, SecretId } from "../src/ids.ts"
// A stage's model, bound once: a provider's model through `connection`, then `bind`. The capabilities (format default
// under the entry's overrides) give prefill, structured, and reasoningBack; effort and maxOutputTokens come from the
// model entry, ttl and hat from the connection; what nobody set is absent, not undefined.
import assert from "node:assert/strict"
import { bind } from "../src/connection.ts"
import { connection, type Provider, type Secret } from "../src/providers.ts"

const key: Secret = { id: SecretId.make("s"), name: "K", type: "api_key", value: "sk-0123456789abcdef" }
const p: Provider = {
  id: ProviderId.make("relay"),
  name: "Relay",
  enabled: true,
  defaultFormat: "anthropic",
  endpoints: {
    anthropic: { url: "https://relay.example" },
    gemini: { url: "https://relay.example" },
    "openai-compatible": { url: "https://relay.example/v1", exactPrefix: true },
  },
  secret: SecretId.make("s"),
  cache: "1h",
  models: [],
}

test("every knob set: the entry's over the format's defaults (anthropic: no prefill", () => {
  // every knob set: the entry's over the format's defaults (anthropic: no prefill, no reasoning back)
  // a hat is the routing's, put on by the library: bind carries it, the model entry names none
  const { model: _fullModel, ...full } = bind({
    ...connection(
      p,
      {
        id: ModelId.make("claude"),
        effort: "high",
        maxOutputTokens: 2048,
        chatSampling: { temperature: 0 },
        capabilities: { prefill: true },
      },
      key,
    ),
    hat: "h",
  })
  assert.deepEqual(full, {
    connection: "relay/claude",
    format: "anthropic",
    tools: true,
    prefill: true,
    structured: "schema",
    reasoningBack: false,
    effort: "high",
    maxOutputTokens: 2048,
    chatSampling: { temperature: 0 },
    cache: "1h",
    hat: "h",
  })
})

test("nothing set: the format's defaults (gemini: prefill false), and no key for what is absent", () => {
  const { cache: _, ...bare } = p
  const { model: _plainModel, ...plain } = bind(connection(bare, { id: ModelId.make("g"), format: "gemini" }, key))
  assert.deepEqual(plain, {
    connection: "relay/g",
    format: "gemini",
    tools: true,
    prefill: false,
    structured: "schema",
    reasoningBack: true,
  })
  assert.equal(bind(connection(p, { id: ModelId.make("text-only"), capabilities: { tools: false } }, key)).tools, false)
  assert.equal(
    bind(
      connection(
        p,
        { id: ModelId.make("bridge"), format: "openai-compatible", capabilities: { structured: "tool" } },
        key,
      ),
    ).structured,
    "tool",
  )
})
