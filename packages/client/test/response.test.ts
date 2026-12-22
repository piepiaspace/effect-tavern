import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { errorText, isPackTransferError, responseError, responseValue, streamLost } from "../src/response.ts"
import { t } from "../src/i18n.ts"
test("reader-facing errors use translated codes and never repeat arbitrary response text", () => {
  assert.equal(errorText(streamLost()), t("app.connectionLost"))
  for (const e of [new SyntaxError("unexpected token"), "HTTP 503", Object.assign(new Error("x"), { code: "unknown" })])
    assert.equal(errorText(e), t("common.actionFailed"))
})

const busy = () => new Response(JSON.stringify({ message: "story is busy", code: "busy" }), { status: 409 })

test("a refused response carries its message and code", async () => {
  const streamError = await responseError(busy())

  assert.equal(streamError.message, "story is busy")
  assert.equal(streamError.code, "busy")
  await assert.rejects(
    responseValue(busy()),
    (e: Error & { code?: string }) => e.message === streamError.message && e.code === "busy",
  )
  assert.equal(
    (await responseError(new Response("upstream unavailable", { status: 502 }))).message,
    "upstream unavailable",
  )
  assert.equal((await responseError(new Response("", { status: 503 }))).message, "HTTP 503")
  const hidden = await responseError(Response.json({ code: "internal", message: "" }, { status: 500 }))
  assert.deepEqual([hidden.code, hidden.message], ["internal", "HTTP 500"])
  const transfer = await responseError(
    new Response(
      JSON.stringify({
        message: "format[0]: missing label",
        code: "pack-transfer",
        reason: "invalid-item",
        section: "format",
        index: 0,
      }),
      { status: 400 },
    ),
  )
  assert.ok(isPackTransferError(transfer))
  assert.equal(transfer._tag, "tavern/PackTransferError")
  assert.equal(transfer.code, "pack-transfer")
  assert.deepEqual(
    [transfer.reason, transfer.section, transfer.index, transfer.message],
    ["invalid-item", "format", 0, "format[0]: missing label"],
  )
  assert.deepEqual(await responseValue(new Response('{"ok":true}')), { ok: true })
  for (const [code, key] of [
    ["pack-palette-full", "packs.paletteFull"],
    ["pack-palette-tag", "packs.paletteInvalid"],
    ["pack-palette-active", "packs.paletteActive"],
  ] as const) {
    const failure = await responseError(Response.json({ message: "Invalid pack", code }, { status: 400 }))
    assert.equal(failure.code, code)
    assert.equal(errorText(failure), t(key))
  }
})
