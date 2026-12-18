import { test } from "vite-plus/test"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { open } from "../src/data.ts"
import { checkpointObject, checkpointValue } from "../src/checkpoint.ts"
// v17 → v18 (sqlite.ts `migrateTurnStages`): every pair of the old settlement
// and passage statuses becomes the node's stage outcomes, a running one ("pending") none; the five old keys and the
// "cap" end are gone; the rest of the node and the calls filed under it stay as they were.

const SETTLEMENT = ["committed-work", "committed-empty", "pending", "failed", "skipped", "absent"] as const
const PASSAGE = ["absent", "pending", "committed", "skipped", "failed"] as const

test("v25 libraries receive the v26 routing and stage cleanup", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v25-remnants-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    const model = { provider: "p", model: "m" }
    db.query("insert into routing(id,json) values(1,?)").run(
      JSON.stringify({
        default: model,
        stages: { decide: model, check: model, record: model },
        stageHats: { check: "old", record: "current" },
      }),
    )
    db.query("insert into story(id,card,head,next,updated) values(1,'old',0,1,1)").run()
    db.query("insert into node(story,id,parent,json) values(1,0,null,?)").run(
      JSON.stringify({
        id: 0,
        parent: null,
        sibling: "rewrite",
        stages: { check: { status: "committed" }, record: { status: "committed" } },
        theaters: { aside: "legacy output" },
      }),
    )
    db.query("insert into node(story,id,parent,json) values(1,1,0,?)").run(
      JSON.stringify({ id: 1, parent: 0, stages: { check: { status: "committed" } } }),
    )
    db.exec("alter table story drop column dreaming; pragma user_version=25")
    db.close()
    open(file).close()
    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], 33)
      assert.deepEqual(JSON.parse((after.query("select json from routing").get() as { json: string }).json), {
        default: model,
        stages: { record: model },
        stageHats: { record: "current" },
      })
      assert.deepEqual(JSON.parse((after.query("select json from node").get() as { json: string }).json), {
        id: 0,
        parent: null,
        stages: { record: { status: "committed" } },
        theaters: { aside: "legacy output" },
        proseStatus: "omitted",
      })
      assert.deepEqual(JSON.parse((after.query("select json from node where id = 1").get() as { json: string }).json), {
        id: 1,
        parent: 0,
        proseStatus: "omitted",
      })
    } finally {
      after.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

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
    db.exec("alter table story drop column dreaming; pragma user_version = 17")
    db.close()

    open(file).close()
    const after = new Database(file)
    assert.equal(after.query("pragma user_version").values()[0][0], 33)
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
      assert.equal(t["proseStatus"], "generated", `${id}`)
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

test("v28 libraries lose the director whole: the card's spec, a node's notebook and its direct stage (#343)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v28-director-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    const card = { id: "c", fiction: [], greetings: [], lore: [], guard: [], director: { playbook: "两句简介" } }
    db.query("insert into card(id,title,json,updated) values('c','c',?,1)").run(JSON.stringify(card))
    // the card's anchor, pinned before the cut: it carries the director too
    const pinned = checkpointObject(checkpointValue("card", card))
    db.query("insert into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,1)").run(
      pinned.hash,
      pinned.body,
      pinned.size,
    )
    db.query("insert into checkpoint(kind,entity_id,hash,origin_edited,updated_at) values('card','c',?,0,null)").run(
      pinned.hash,
    )
    db.query("insert into story(id,card,head,next,updated) values(1,'c',1,2,1)").run()
    db.query("insert into node(story,id,parent,json) values(1,0,null,?)").run(
      JSON.stringify({
        id: 0,
        parent: null,
        direction: "Player note: 独自出发",
        notebook: { nextDirection: "天光后两人结伴上路", beats: ["辞行"] },
        notebookEdited: true,
        stages: { direct: { status: "failed", error: "blocked" } },
      }),
    )
    db.query("insert into node(story,id,parent,json) values(1,1,0,?)").run(
      JSON.stringify({
        id: 1,
        parent: 0,
        motifs: ["灯影"],
        stages: { direct: { status: "failed" }, record: { status: "committed" } },
      }),
    )
    db.exec("alter table story drop column dreaming; pragma user_version=28")
    db.close()
    open(file).close()
    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], 33)
      const { director: _, ...kept } = card
      assert.deepEqual(JSON.parse((after.query("select json from card").get() as { json: string }).json), kept)
      // the anchor is cut the same way: the card stays clean against it, and the old body is collected
      const anchor = after.query("select hash from checkpoint where kind='card' and entity_id='c'").get() as {
        hash: string
      }
      assert.equal(anchor.hash, checkpointObject(checkpointValue("card", kept)).hash)
      assert.equal(after.query("select count(*) from blob where hash = ?").values(pinned.hash)[0][0], 0)
      const node = (id: number) =>
        JSON.parse((after.query("select json from node where id = ?").get(id) as { json: string }).json)
      // director, notebook, direction, and direct stage are all stripped
      assert.deepEqual(node(0), { id: 0, parent: null, proseStatus: "omitted" })
      assert.deepEqual(node(1), {
        id: 1,
        parent: 0,
        motifs: ["灯影"],
        stages: { record: { status: "committed" } },
        proseStatus: "omitted",
      })
    } finally {
      after.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("v29 libraries receive the v30 story dreaming switch, null: the card's", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v29-dreaming-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    db.query("insert into story(id,card,head,next,updated) values(1,'old',0,1,1)").run()
    db.exec("alter table story drop column dreaming; pragma user_version=29")
    db.close()
    const data = open(file)
    try {
      assert.equal(data.stories.get(StoryId.make(1))?.dreaming, null)
      assert.equal(data.stories.patch(StoryId.make(1), { dreaming: false }, false)?.dreaming, false)
    } finally {
      data.close()
    }
    const after = new Database(file)
    try {
      assert.equal(after.query("pragma user_version").values()[0][0], 33)
      const cols = after
        .query("select name, type, dflt_value from pragma_table_info('story') where name = 'dreaming'")
        .all()
      assert.deepEqual(cols, [{ name: "dreaming", type: "INTEGER", dflt_value: null }])
      assert.equal((after.query("select dreaming from story where id = 1").get() as { dreaming: number }).dreaming, 0)
    } finally {
      after.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
