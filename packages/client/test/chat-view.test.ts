import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { ModelId, ProviderId, ObjectId, PackId } from "@effect-tavern/runtime/src/ids.ts"
import { chatFailure, comparisonRows } from "../src/chat-view.ts"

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

test("an empty playground column leaves common agent instructions collapsible", () => {
  const input = { text: "A" }
  const base = { provider: ProviderId.make("p"), model: ModelId.make("m"), windowCeiling: null }
  const agent = (end: string, autoApply: boolean) => ({
    input,
    run: {
      ...base,
      mode: "agent" as const,
      hasSystemPrompt: true,
      systemPromptPreview: "x".repeat(70) + end,
      autoApply,
    },
  })
  const columns = comparisonRows([
    { input, run: { ...base, hasSystemPrompt: false } },
    agent("A", false),
    agent("B", true),
  ])
  assert.deepEqual(
    columns.map((c) => c.find((r) => r.key === "system")?.value),
    ["", "…" + "x".repeat(20) + "A", "…" + "x".repeat(20) + "B"],
  )
  assert.ok(columns.every((c) => c.some((r) => r.key === "autoApply" && r.differs)))
})

test("chat refusals translate the structured HTTP protocol error", async () => {
  const { responseError } = await import("../src/response.ts")
  const { t } = await import("../src/i18n.ts")
  const error = await responseError(
    Response.json(
      {
        code: "protocol-conflict",
        message: "unsupported",
        conflicts: [{ code: "tools-unsupported", message: "unsupported" }],
      },
      { status: 409 },
    ),
  )
  assert.equal(chatFailure(error), t("chat.conflict.tools-unsupported"))
  assert.equal(chatFailure({ code: "stale-revision", message: "stale" }), t("chat.stale"))
  assert.equal(chatFailure({ code: "rejected", message: "rejected" }), t("chat.rejected"))
})
