import { test } from "vite-plus/test"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
// v17 → v18 (sqlite.ts `migrateTurnStages`, docs/turn-pipeline-sdd-brief.md §五 4): every pair of the old settlement
// and passage statuses becomes the node's stage outcomes, a running one ("pending") none; the five old keys and the
// "cap" end are gone; the rest of the node and the calls filed under it stay as they were.

const SETTLEMENT = ["committed-work", "committed-empty", "pending", "failed", "skipped", "absent"] as const
const PASSAGE = ["absent", "pending", "committed", "skipped", "failed"] as const

const old = (settlement: (typeof SETTLEMENT)[number], passage: (typeof PASSAGE)[number], id: number) => {
  const work = settlement === "committed-work"
  return {
    id,
    parent: 0,
    input: { text: `t${id}` },
    read: [],
    beats: [],
    answers: {},
    end: id % 2 ? "cap" : "end",
    brief: { must: [], may: [] },
    reply: [{ type: "text", text: `prose ${id}` }],
    fired: [],
    violated: [],
    deliveries: [],
    opportunities: [],
    products: work ? { notes: "N" } : {},
    changes: [],
    ...(settlement !== "absent" && {
      settlementStatus: settlement.startsWith("committed") ? "committed" : settlement,
      settlementVersion: 2,
      settlementAttempt: 1,
    }),
    ...(settlement === "failed" && { settlementError: "record unavailable" }),
    ...(passage !== "absent" && { passageStatus: passage }),
  }
}

/** What v18 makes of a pair: the record's outcome when it closed with something written, skipped or failed; the
 *  passage's when it closed; nothing for a running one. */
const want = (settlement: (typeof SETTLEMENT)[number], passage: (typeof PASSAGE)[number]) => {
  const record =
    settlement === "committed-work"
      ? { status: "committed" }
      : settlement === "skipped"
        ? { status: "skipped" }
        : settlement === "failed"
          ? { status: "failed", error: "record unavailable" }
          : undefined
  const p =
    passage === "committed" || passage === "skipped"
      ? { status: passage }
      : passage === "failed"
        ? { status: "failed", ...(settlement === "failed" && { error: "record unavailable" }) }
        : undefined
  const stages = { ...(record && { record }), ...(p && { passage: p }) }
  return Object.keys(stages).length ? stages : undefined
}

test("v17 → v18: every old settlement and passage status becomes the node's stage outcomes, and the calls stay", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-stages-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    db.exec("pragma foreign_keys=on")
    db.prepare("insert into story (id, card, head, next, updated) values (1, 'wuxia', 0, 100, 1)").run()
    db.prepare("insert into node (story, id, parent, json) values (1, 0, null, ?)").run(
      JSON.stringify(old("absent", "absent", 0)),
    )
    const pairs = SETTLEMENT.flatMap((s) => PASSAGE.map((p) => [s, p] as const))
    pairs.forEach(([s, p], i) => {
      db.prepare("insert into node (story, id, parent, json) values (1, ?, 0, ?)").run(
        i + 1,
        JSON.stringify(old(s, p, i + 1)),
      )
      db.prepare("insert into call (story, node, json) values (1, ?, ?)").run(
        i + 1,
        JSON.stringify({ phase: "record" }),
      )
    })
    db.exec("pragma user_version = 17")
    db.close()

    open(file).close()
    const after = new Database(file)
    assert.equal(after.query("pragma user_version").values()[0][0], 18)
    const rows = after.query("select id, json from node where story = 1 order by id").all() as {
      id: number
      json: string
    }[]
    for (const { id, json } of rows) {
      const t = JSON.parse(json) as Record<string, unknown>
      for (const key of [
        "settlementStatus",
        "settlementVersion",
        "settlementAttempt",
        "settlementError",
        "passageStatus",
      ])
        assert.equal(key in t, false, `${id} ${key}`)
      assert.equal(t["end"], "end", `${id}`)
      assert.ok(!json.includes('"pending"'), json)
      if (id === 0) continue
      const [s, p] = pairs[id - 1]
      assert.deepEqual(t["stages"], want(s, p), `${s} / ${p}`)
      assert.deepEqual(t["reply"], [{ type: "text", text: `prose ${id}` }])
    }
    // an update in place, not a delete and insert: every call is still filed under its node
    assert.equal(after.query("select count(*) from call where story = 1").values()[0][0], pairs.length)
    after.close()
    // and the store reads the migrated nodes as turns
    const data = open(file)
    assert.equal(data.store(StoryId.make(1)).read()!.nodes.length, pairs.length + 1)
    data.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
