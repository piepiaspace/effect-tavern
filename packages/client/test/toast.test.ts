import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { HINT_COOLDOWN_MS, notify, toaster } from "../src/toast.ts"

test("notify deduplicates active identical toasts instead of stacking copies", () => {
  notify.dismiss()
  notify.info("Save complete")
  notify.info("Save complete")
  notify.info("Save complete")
  assert.equal(toaster.toasts().length, 1)
  assert.equal(toaster.toasts()[0]?.description, "Save complete")

  notify.error("Network error")
  notify.error("Network error")
  assert.equal(toaster.toasts().length, 2)
  notify.dismiss()
})

test("notify.hint silences repeated advisory hints during the cooldown window", () => {
  notify.dismiss()
  const t0 = 1_700_000_000_000
  const key = "hat-note:gemini_unstreamed"
  const msg = "Gemini unstreamed"

  assert.equal(notify.hint(key, msg, HINT_COOLDOWN_MS, t0), true)
  assert.equal(toaster.toasts().length, 1)

  // Rapid repeat and later repeat within 24h are silenced
  assert.equal(notify.hint(key, msg, HINT_COOLDOWN_MS, t0 + 100), false)
  assert.equal(notify.hint(key, msg, HINT_COOLDOWN_MS, t0 + HINT_COOLDOWN_MS - 1), false)
  assert.equal(toaster.toasts().length, 1)

  // After 24h cooldown expires, it can appear once again
  notify.dismiss()
  assert.equal(notify.hint(key, msg, HINT_COOLDOWN_MS, t0 + HINT_COOLDOWN_MS), true)
  assert.equal(toaster.toasts().length, 1)
  notify.dismiss()
})

test("notify supports success, action options, and targeted id dismissal", () => {
  notify.dismiss()
  let retried = 0
  notify.success("Saved", "save-ok")
  notify.error("Save failed", {
    id: "save-err",
    action: {
      label: "Retry",
      onAction: () => {
        retried++
      },
    },
  })
  assert.equal(toaster.toasts().length, 2)
  const errToast = toaster.toasts().find((x) => x.id === "save-err")
  assert.equal(errToast?.type, "error")
  assert.equal(errToast?.action?.label, "Retry")
  assert.equal(errToast?.duration, 5500)
  assert.equal(typeof errToast?.action?.onAction, "function")
  assert.equal(retried, 0)

  notify.dismiss("save-err")
  assert.equal(toaster.toasts().length, 1)
  assert.equal(toaster.toasts()[0]?.id, "save-ok")
  notify.dismiss()
})
