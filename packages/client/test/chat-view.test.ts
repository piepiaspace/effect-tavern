import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { ModelId, ProviderId, ObjectId, PackId } from "@effect-tavern/runtime/src/ids.ts"
import { comparisonRows } from "../src/chat-view.ts"

test("comparisons keep the model and surface edits even beyond a shared instruction preview", () => {
  const input = { text: "A" }
  const run = {
    provider: ProviderId.make("provider"),
    model: ModelId.make("model"),
    windowCeiling: null,
    hasSystemPrompt: true,
    systemPromptPreview: "shared opening",
    systemPromptHash: ObjectId.make("a".repeat(64)),
  }
  const [literary] = comparisonRows([
    { input, run: { ...run, mode: "playground", pack: PackId.make("noir") } },
    { input, run: { ...run, mode: "agent" } },
  ])
  assert.deepEqual(
    literary.filter((r) => r.differs).map((r) => r.key),
    ["mode", "pack"],
  )
  const original = { input, run }
  const edited = { input: { text: "B" }, run: { ...run, systemPromptHash: ObjectId.make("b".repeat(64)) } }
  assert.deepEqual(
    comparisonRows([original, original, { input }]).map((rows) => rows.map((r) => r.key)),
    [["model"], ["model"], []],
  )
  for (const rows of comparisonRows([original, edited])) {
    assert.deepEqual(
      rows.filter((r) => r.differs).map((r) => r.key),
      ["input", "system"],
    )
  }
})
