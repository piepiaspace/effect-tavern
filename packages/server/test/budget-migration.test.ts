import { test } from "vite-plus/test"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { open } from "../src/data.ts"
// sqlite-story-policy.ts `migrateWindowBudget`: a library whose routing keeps a fold ratio opens with the ceiling that
// ratio resolved to on its narrate model, the ratio gone, and each story with a budget of its own to set (null).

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
    const version = db.query("pragma user_version").values()[0][0] as number
    db.exec(`alter table story drop column policy; alter table story drop column budget;
      alter table story add column dreaming integer; pragma user_version = ${version - 1}`)
    if (contextTokens !== undefined)
      db.query("insert into provider(id,name,json) values('p','P',?)").run(provider(contextTokens))
    db.query("insert or replace into routing(id,json) values(1,?)").run(JSON.stringify(routing))
    db.query("insert into story(id,card,head,next,updated) values(1,'c',0,1,1)").run()
    db.close()
    const data = open(file)
    try {
      return { routing: data.routing.read(), story: data.stories.get(StoryId.make(1))?.budget }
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
  assert.deepEqual(opened({ ...pair, foldThreshold: 0.25 }, 128_000), {
    routing: { ...pair, budget: { ceiling: 24_000 } },
    story: null,
  })
  // a ratio of 1 never cut: the model holds what it holds
  assert.deepEqual(opened({ ...pair, foldThreshold: 1 }, 128_000).routing, { ...pair, budget: { ceiling: null } })
  // one that reached the old cap is the default now: nothing stored
  assert.deepEqual(opened({ ...pair, foldThreshold: 0.75 }, 200_000).routing, pair)
  // no model to read: the default context the ratio was a share of
  assert.deepEqual(opened({ foldThreshold: 0.3 }).routing, { budget: { ceiling: 30_400 } })
  // no ratio: the routing as it was
  assert.deepEqual(opened(pair, 128_000).routing, pair)
})
