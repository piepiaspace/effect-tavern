import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { identify, type Names, splitId } from "../src/names.ts"

// entries as models.dev has them (packages/server/src/names.json)
const names = {
  "meta/muse-spark-1.1": { name: "Muse Spark 1.1", family: "muse" },
  "moonshotai/kimi-k2": { name: "Kimi K2 0711", family: "kimi-k2" },
  "zhipuai/glm-4.5": { name: "GLM-4.5", family: "glm" },
  "anthropic/claude-3-7-sonnet-20250219": { name: "Claude Sonnet 3.7", family: "claude-sonnet" },
  "anthropic/claude-sonnet-4-5": { name: "Claude Sonnet 4.5 (latest)", family: "claude-sonnet" },
  "anthropic/claude-sonnet-4-5-20250929": { name: "Claude Sonnet 4.5", family: "claude-sonnet" },
  "openai/gpt-4o": { name: "GPT-4o", family: "gpt" },
  "openai/gpt-4o-2024-11-20": { name: "GPT-4o (2024-11-20)", family: "gpt" },
  "openai/gpt-5.4": { name: "GPT-5.4", family: "gpt" },
  "deepseek/deepseek-v4-flash": { name: "DeepSeek V4 Flash", family: "deepseek-flash" },
  "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash", family: "deepseek-flash" },
  "minimax/minimax-m2.1": { name: "MiniMax M2.1", family: "minimax" },
  "openai/gpt-oss-20b": { name: "GPT OSS 20B", family: "gpt-oss" },
}
const lookup = (table: Names, id: string) => identify(table, id).known
const muse = { owner: "meta", name: "Muse Spark 1.1", family: "muse" }
test("a model name is found by its path, then by its last segment", () => {
  assert.deepEqual(lookup(names, "meta/muse-spark-1.1"), muse) // exact owner/model
  assert.deepEqual(lookup(names, "muse-spark-1.1"), muse) // last path segment
  assert.deepEqual(lookup(names, "relay/meta/muse-spark-1.1"), muse)
})

test("relay spellings: case, owner aliases, dotted versions, a date tail on the table's side", () => {
  assert.equal(lookup(names, "moonshotai/Kimi-K2")?.name, "Kimi K2 0711")
  assert.deepEqual(lookup(names, "zai-org/GLM-4.5"), { owner: "zhipuai", name: "GLM-4.5", family: "glm" })
  assert.equal(lookup(names, "anthropic/claude-3.7-sonnet")?.name, "Claude Sonnet 3.7")
  assert.equal(lookup(names, "claude-sonnet-4-5")?.name, "Claude Sonnet 4.5") // " (latest)" dropped
  assert.equal(lookup(names, "claude-sonnet-4-5-latest")?.name, "Claude Sonnet 4.5")
  assert.equal(lookup(names, "gpt-4o-2024-11-20")?.name, "GPT-4o (2024-11-20)") // its own dated entry, not the alias
})

test("nothing: the caller shows the id", () => {
  assert.equal(lookup(names, "some/unknown-model-x"), undefined)
  assert.equal(lookup(names, "spark"), undefined)
})

test("one cut of an id: its bare name, its path, and the owner the lists group by", () => {
  assert.deepEqual(splitId("accounts/fireworks/glm-5.3"), { path: "accounts/fireworks", bare: "glm-5.3" })
  assert.deepEqual(splitId("glm-5.3"), { path: "", bare: "glm-5.3" })
  assert.deepEqual(splitId("odd/"), { path: "", bare: "odd/" })
  // the table's owner whatever the relay files it under, so one maker is one group
  for (const id of ["zai-org/GLM-4.5", "z-ai/glm-4.5", "glm-4.5"]) assert.equal(identify(names, id).owner, "zhipuai")
  // unknown to it: the path's own word, never cut at its hyphen; then the name's first
  assert.equal(identify(names, "z-ai/glm-99").owner, "z-ai")
  assert.equal(identify(names, "relay/Stealth/crux-alpha:free").owner, "stealth")
  assert.equal(identify(names, "crux-alpha").owner, "crux")
})

test("relay tiers, variants, quant, dates, Bedrock ARNs and host reprefixes resolve with distinct displayName", () => {
  // gateway speed tiers & variants stay distinct via parenthesized remainder
  assert.equal(identify(names, "deepseek-v4-flash").displayName, "DeepSeek V4 Flash")
  assert.equal(identify(names, "deepseek-v4-flash-fast").displayName, "DeepSeek V4 Flash (fast)")
  assert.equal(identify(names, "deepseek-v4.1-flash-fast").displayName, "DeepSeek V4.1 Flash (fast)")
  assert.equal(identify(names, "deepseek-v4.1-flash-ultrafast").displayName, "DeepSeek V4.1 Flash (ultrafast)")
  assert.equal(identify(names, "deepseek-v4-flash-fast").owner, "deepseek")

  // colon, paren, quant, and stacked fixpoint suffixes
  assert.equal(identify(names, "deepseek/deepseek-v4-flash:free").displayName, "DeepSeek V4 Flash (free)")
  assert.equal(identify(names, "deepseek-v4-flash(free)").displayName, "DeepSeek V4 Flash (free)")
  assert.equal(identify(names, "glm-4.5-fp8").displayName, "GLM-4.5 (fp8)")
  assert.equal(
    identify(names, "deepseek-v4-flash-thinking-20250725").displayName,
    "DeepSeek V4 Flash (thinking, 20250725)",
  )

  // multi-format date snapshots (YYMMDD, MMDD, Vertex @rev)
  assert.equal(identify(names, "kimi-k2-250905").displayName, "Kimi K2 0711 (250905)")
  assert.equal(identify(names, "gpt-4o-0125").displayName, "GPT-4o (0125)")
  assert.equal(identify(names, "gpt-4o@001").displayName, "GPT-4o (001)")
  // exact dated entry does not duplicate its date
  assert.equal(identify(names, "gpt-4o-2024-11-20").displayName, "GPT-4o (2024-11-20)")
  // -latest / :latest are pure aliases, not tiers
  assert.equal(identify(names, "claude-sonnet-4-5-latest").displayName, "Claude Sonnet 4.5")
  assert.equal(identify(names, "claude-sonnet-4-5:latest").displayName, "Claude Sonnet 4.5")

  // Bedrock ARNs, Fireworks `p` versions, MiniMax shorthand, OCI colon size, host reprefixes
  assert.equal(identify(names, "us.anthropic.claude-sonnet-4-5-v1:0").displayName, "Claude Sonnet 4.5")
  assert.equal(identify(names, "accounts/fireworks/models/deepseek-v4p1-flash").displayName, "DeepSeek V4.1 Flash")
  assert.equal(identify(names, "mm-m2.1").displayName, "MiniMax M2.1")
  assert.equal(identify(names, "gpt-oss:20b").displayName, "GPT OSS 20B")
  assert.equal(identify(names, "aihubmix-gpt-5.4").displayName, "GPT-5.4")
  assert.equal(identify(names, "zai-org-glm-4.5").displayName, "GLM-4.5")

  // unknown falls back to bare id verbatim
  assert.equal(identify(names, "some/unknown-model-x").displayName, "unknown-model-x")
})
