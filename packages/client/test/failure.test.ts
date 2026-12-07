import { test } from "vite-plus/test"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import assert from "node:assert/strict"
import { failureText } from "../src/failure.ts"
import { chooseLocale, locale } from "../src/i18n.ts"

const body = "<html>Private gateway\n" + "x".repeat(8192) + "</html>"
test("a failure reads the same facts in both languages", () => {
  for (const lang of ["zh-CN", "en"] as const) {
    if (locale() !== lang) chooseLocale(lang)
    assert.equal(
      failureText({ code: "upstream", status: 403, requestId: "req1", message: "Forbidden", body }),
      "HTTP 403 · req1\n" + body,
    )
    assert.ok(failureText({ code: "upstream", message: "ECONNRESET" }).endsWith("\nECONNRESET"))
    const incident = failureText({ code: "internal", message: "private stack", story: StoryId.make(71), at: 1 })
    assert.match(incident, /71/)
    assert.doesNotMatch(incident, /private stack/)
  }
})
