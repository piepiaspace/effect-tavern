import { test } from "vite-plus/test"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { latest } from "../src/sqlite-schema.ts"
import { dehydrateCall } from "../src/stored-call.ts"
// v33 → v34 (sqlite-story-policy.ts `migrateRecentWindow`, #350): the install's ceiling is the recent transcript's and
// the only one, kept in whatever shape it is stored; a story's own goes with its column; the prose handoff goes off
// every node, and the direct calls that wrote one with it, their stored payloads collected.

const pair = { default: { provider: "p", model: "m" } }
const told = "她站在十年前分别的栈桥上。".repeat(16) // long enough to be stored as a blob beside its call

/** A direct call as the store files it (sqlite-calls.ts), its long text in the blob table. */
const filed = (db: Database, node: number, task: "handoff" | "dream") => {
  const { envelope, objects } = dehydrateCall({
    kind: "call",
    phase: "direct",
    msgs: [],
    out: { [task]: `${task}:${told}` },
    usage: { input: 1, output: 1 },
    ms: 1,
    task,
  } as unknown as Call)
  db.query("insert into call(story,node,json) values(1,?,?)").run(node, JSON.stringify(envelope))
  const seq = db.query("select max(seq) from call").values()[0][0] as number
  for (const [hash, body] of objects) {
    db.query("insert or ignore into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,1)").run(
      hash,
      body,
      body.length,
    )
    db.query("insert into call_ref(seq,hash) values(?,?)").run(seq, hash)
  }
  return [...objects.keys()]
}

/** A library at v33 (the story's own `budget` column back) with the routing row `routing` (none: no row), a story whose
 *  own ceiling is set, a node carrying a handoff beside one that never did, and a handoff and a dream call; opened. */
const opened = (routing: Record<string, unknown> | undefined) => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-recent-window-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    db.exec("alter table story add column budget text; pragma user_version = 33")
    db.exec("delete from routing")
    if (routing) db.query("insert into routing(id,json) values(1,?)").run(JSON.stringify(routing))
    db.query(`insert into story(id,card,head,next,updated,budget) values(1,'c',1,2,1,'{"ceiling":20000}')`).run()
    const handed = { input: { text: "上栈桥" }, prose: "她走上栈桥。", handoff: "前情：两人在渡口分别。" }
    const plain = { input: { text: "继续" }, prose: "潮声。" }
    db.query("insert into node(story,id,parent,json) values(1,0,null,?)").run(JSON.stringify(handed))
    db.query("insert into node(story,id,parent,json) values(1,1,0,?)").run(JSON.stringify(plain))
    const [handoffBlob] = filed(db, 0, "handoff")
    const [dreamBlob] = filed(db, 1, "dream")
    const routingBefore = db.query("select json from routing").values()
    db.close()

    const data = open(file)
    let read
    try {
      read = { routing: data.routing.read(), story: data.stories.get(StoryId.make(1)) }
    } finally {
      data.close()
    }
    const raw = new Database(file)
    try {
      return {
        ...read,
        routingBefore,
        routingAfter: raw.query("select json from routing").values(),
        version: raw.query("pragma user_version").values()[0][0],
        columns: raw.query("select name from pragma_table_info('story') where name = 'budget'").values(),
        nodes: raw.query("select id, json from node order by id").values() as [number, string][],
        handed,
        plain,
        tasks: (raw.query("select json from call order by seq").values() as [string][]).map(
          ([json]) => (JSON.parse(json) as { call: { task: string } }).call.task,
        ),
        blobs: [handoffBlob, dreamBlob].map(
          (h) => raw.query("select count(*) from blob where hash = ?").values(h)[0][0],
        ),
      }
    } finally {
      raw.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("v34 keeps the install's ceiling in every stored shape and drops the story's own", () => {
  // unset (no row, or a row without one: the app's default), a number the player typed, and null (no cap of theirs)
  for (const routing of [
    undefined,
    pair,
    { ...pair, budget: { ceiling: 20_000 } },
    { ...pair, budget: { ceiling: null } },
  ]) {
    const r = opened(routing)
    const label = JSON.stringify(routing)
    assert.equal(r.version, latest, label)
    assert.deepEqual(r.routingAfter, r.routingBefore, `the routing row untouched: ${label}`)
    assert.deepEqual(r.routing, routing, label)
    assert.deepEqual(r.columns, [], "the story's own ceiling goes with its column")
    assert.ok(r.story && !("budget" in r.story), "a story row names no ceiling of its own")
  }
})

test("v34 takes the handoff off every node and the calls that wrote one, their blobs collected", () => {
  const r = opened(pair)
  const { handoff: _, ...rest } = r.handed
  assert.deepEqual(
    r.nodes.map(([id, json]) => [id, JSON.parse(json)]),
    [
      [0, rest],
      [1, r.plain],
    ],
  )
  assert.equal(r.nodes[1][1], JSON.stringify(r.plain), "a node that never had a handoff is not rewritten")
  assert.deepEqual(r.tasks, ["dream"], "the dream's call stays, the handoff's goes")
  assert.deepEqual(r.blobs, [0, 1], "the handoff call's payload collected, the dream's kept")
})
