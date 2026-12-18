import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"

test("v18 → v19 makes an existing decision connection explicitly native", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-decision-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    const native = { enabled: true, driver: "google", model: "test", secret: "key", proxy: false }
    db.query("insert into decision values (1,?)").run(JSON.stringify(native))
    db.exec("alter table story drop column policy; alter table story drop column budget; pragma user_version=18")
    db.close()
    const upgraded = open(file)
    try {
      assert.deepEqual(upgraded.decision.read(), { ...native, mode: "native" })
    } finally {
      upgraded.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
