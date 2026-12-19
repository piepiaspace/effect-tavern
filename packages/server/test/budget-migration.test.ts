import { test } from "vite-plus/test"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
// sqlite-story-policy.ts `migrateWindowBudget` (v32 → v33): a library whose routing keeps a fold ratio opens with the
// ceiling that ratio resolved to on its narrate model, the ratio gone; v34 keeps that ceiling as it is
// (recent-window-migration.test.ts).

const provider = (contextTokens: number) =>
  JSON.stringify({
    id: "p",
    name: "P",
    enabled: true,
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: "https://p.example" } },
    models: [{ id: "m", contextTokens }],
  })

/** The routing a library in the old shape opens with, given the ratio it kept and its narrate model's context. */
const opened = (routing: Record<string, unknown>, contextTokens?: number) => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-budget-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    // the v32 shape: a story's dreaming switch, no policy
    db.exec(
      `alter table story drop column policy; alter table story add column dreaming integer; pragma user_version = 32`,
    )
    if (contextTokens !== undefined)
      db.query("insert into provider(id,name,json) values('p','P',?)").run(provider(contextTokens))
    db.query("insert or replace into routing(id,json) values(1,?)").run(JSON.stringify(routing))
    db.close()
    const data = open(file)
    try {
      return data.routing.read()
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const pair = { default: { provider: "p", model: "m" } }

test("a fold ratio becomes the ceiling it resolved to on the narrate model, once", () => {
  // 0.25 of 128K: 32000 less its reserve, under the old 48K cap
  assert.deepEqual(opened({ ...pair, foldThreshold: 0.25 }, 128_000), { ...pair, budget: { ceiling: 24_000 } })
  // a ratio of 1 never cut: the model holds what it holds
  assert.deepEqual(opened({ ...pair, foldThreshold: 1 }, 128_000), { ...pair, budget: { ceiling: null } })
  // one that reached the old cap was on the default of the day: nothing stored, it follows the default
  assert.deepEqual(opened({ ...pair, foldThreshold: 0.75 }, 200_000), pair)
  // no model to read: the default context the ratio was a share of
  assert.deepEqual(opened({ foldThreshold: 0.3 }), { budget: { ceiling: 30_400 } })
  // no ratio (the player never moved it off the default share): the routing as it was, whatever the model holds, so
  // the install follows the app's default and the model's own room, never a number the player did not choose
  assert.deepEqual(opened(pair, 128_000), pair)
  assert.deepEqual(opened(pair, 32_000), pair)
})
