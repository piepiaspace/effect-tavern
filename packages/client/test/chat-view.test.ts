import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { ModelId, ProviderId, ObjectId, PackId } from "@effect-tavern/runtime/src/ids.ts"
import { chatFailure, comparisonRows, summaryRows } from "../src/chat-view.ts"

/** A library that names one provider, as the player would have. */
const names = (kind: string, id: string) => (kind === "provider" && id === "provider" ? "cmd" : undefined)
const compare = (versions: Parameters<typeof comparisonRows>[0]) => comparisonRows(versions, names)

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
  const [literary] = compare([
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
    compare([original, original, { input }]).map((rows) => rows.map((r) => r.key)),
    [["model"], ["model"], []],
  )
  for (const rows of compare([original, edited])) {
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
  const columns = compare([{ input, run: { ...base, hasSystemPrompt: false } }, agent("A", false), agent("B", true)])
  assert.deepEqual(
    columns.map((c) => c.find((r) => r.key === "system")?.value),
    ["", "…" + "x".repeat(20) + "A", "…" + "x".repeat(20) + "B"],
  )
  assert.ok(columns.every((c) => c.some((r) => r.key === "autoApply" && r.differs)))
})

test("chat refusals translate the structured HTTP protocol error", async () => {
  const { responseError } = await import("../src/response.ts")
  const { chooseLocale, locale, t } = await import("../src/i18n.ts")
  const { connectionCodes } = await import("@effect-tavern/provider/src/fault.ts")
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
  assert.equal(chatFailure({ code: "connectionLost", message: "" }), t("app.connectionLost"))

  // Upstream provider diagnostics stay intact for model troubleshooting
  assert.equal(
    chatFailure({ code: "upstream", status: 502, requestId: "req-123", body: "bad gateway", message: "fail" }),
    "HTTP 502\nreq-123\nbad gateway",
  )

  // Every ConnectionCode renders localized copy in both locales without leaking raw enum tokens
  const prev = locale()
  try {
    for (const lang of ["zh-CN", "en"] as const) {
      chooseLocale(lang)
      for (const code of Object.keys(connectionCodes)) {
        const text = chatFailure({ code, message: "raw internal detail" })
        assert.ok(text.length > 0, `${lang}:${code} should not be empty`)
        assert.ok(!text.includes(code), `${lang}:${code} must not leak raw code in "${text}"`)
        assert.ok(!text.includes("raw internal detail"), `${lang}:${code} must not leak raw message`)
      }
    }
  } finally {
    chooseLocale(prev)
  }
})

test("a turn's summary gives the figures of its run, and only the rows it has figures for", () => {
  const run = {
    provider: ProviderId.make("provider"),
    model: ModelId.make("model"),
    windowCeiling: null,
    effort: "high",
  }
  const call = (status: "completed" | "failed", ms: number) => ({
    type: "tool-call" as const,
    call: { toolCallId: status + ms, name: "docs_read", input: {}, status, ms },
  })
  const rows = summaryRows(
    {
      run,
      steps: [{ parts: [call("completed", 900), call("failed", 400), { type: "text", text: "done" }] }],
      stats: {
        steps: 3,
        ms: 43396,
        usage: { input: 71681, output: 1512, cacheRead: 55040, cacheWrite: 0, reasoning: 322 },
      },
    } as never,
    names,
  )
  const by = Object.fromEntries(rows.map((r) => [r.key, r.value]))
  assert.deepEqual(Object.keys(by), ["time", "tools", "input", "output", "model", "effort"])
  assert.match(by.time, /43/)
  assert.match(by.tools, /2\D+1/)
  assert.match(by.input, /71,681.*55,040.*77%/)
  assert.doesNotMatch(by.input, /\b0\b/)
  assert.match(by.output, /1,512.*322/)
  assert.equal(by.model, "cmd · model")
  assert.equal(by.effort, "high")
  assert.deepEqual(
    summaryRows({ steps: [{ parts: [{ type: "text", text: "hand-written" }] }] } as never, names).map((r) => r.key),
    [],
  )
})
