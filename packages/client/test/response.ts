import assert from "node:assert/strict"
import { responseError, responseValue } from "../src/response.ts"
import { t } from "../src/i18n.ts"
const busy = () => new Response(JSON.stringify({ error: "story is busy", code: "busy" }), { status: 409 })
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
assert.deepEqual(await responseValue(new Response('{"ok":true}')), { ok: true })
for (const [code, key] of [
  ["pack-palette-full", "packs.paletteFull"],
  ["pack-palette-tag", "packs.paletteInvalid"],
] as const) {
  const failure = await responseError(Response.json({ error: "Invalid pack", code }, { status: 400 }))
  assert.equal(failure.code, code)
  assert.equal(failure.message, t(key))
}
console.log("response ok")
