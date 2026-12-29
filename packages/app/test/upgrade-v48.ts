// The same page code runs over bun:sqlite (upgrade.test.ts) and the app's serveDB (upgrade_test.go).
import assert from "node:assert/strict"
import { readSync, writeSync } from "node:fs"
import type { Database } from "bun:sqlite"
import { checkpointObject } from "../../server/src/checkpoint.ts"
import { upgrade } from "../../server/src/sqlite-schema.ts"
import { asV47 } from "../../server/test/v34.ts"
import { Database as PageDatabase } from "../web/sqlite.ts"

export function checkV48(send: (body: string) => string) {
  const page = globalThis as { XMLHttpRequest?: unknown }
  const saved = page.XMLHttpRequest
  const modes: string[] = []
  page.XMLHttpRequest = class {
    status = 200
    responseText = ""
    open() {}
    send(body: string) {
      modes.push(JSON.parse(body).mode)
      this.responseText = send(body)
      if (JSON.parse(this.responseText).error) this.status = 422
    }
  }
  try {
    const db = new PageDatabase("") as unknown as Database
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV47(db)
    const policy = { lookup: "direct", record: "agent", offstage: false, externalMcp: [{ serverId: "old" }] }
    const body = { title: "茶楼", pipeline: policy }
    const before = checkpointObject({ ...body, id: "tea" })
    db.query("insert into card(id,title,json,updated) values ('tea','茶楼',?,1)").run(JSON.stringify(body))
    db.query("insert into blob(hash,encoding,body,byte_len,created_at) values (?,'utf8',?,?,1)").run(
      before.hash,
      before.body,
      before.size,
    )
    db.query("insert into anchor(id,kind,entity_id,is_pin,hash,created_at) values ('pin','card','tea',1,?,1)").run(
      before.hash,
    )
    db.query("insert into story(id,card,updated,policy) values (1,'tea',1,?)").run(JSON.stringify(policy))
    db.query("insert into node(story,id,json) values (1,1,?)").run(
      JSON.stringify({ commandStages: policy, frozenPlan: { lookup: "direct" } }),
    )
    db.query("insert into story(id,kind,chat,updated) values (2,'chat',?,1)").run(
      JSON.stringify({
        mode: "agent",
        agentPrompt: "长话短说",
        autoApply: true,
        effort: "high",
        window: { ceiling: 8000 },
      }),
    )
    db.exec(`insert into routing values(1,'{"default":{"provider":"p","model":"m"},"budget":{"ceiling":null}}')`)
    modes.length = 0
    upgrade(db, 47)
    // v48 crosses 6 times, v49 crosses 3 times (begin, single exec, pragma user_version = 49; commit), v50 crosses 4
    // times on a library with no saved themes (begin, create, look for the old tables, commit).
    const v50 = ["exec", "exec", "rows", "exec"]
    assert.deepEqual(modes, ["exec", "exec", "rows", "run", "exec", "exec", "exec", "exec", "exec", ...v50])
    assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
    assert.deepEqual(
      db
        .query(`select json_type(policy,'$.lookup'), json_type(policy,'$.offstage'),
      json_type(policy,'$.externalMcp'), json_type(json,'$.commandStages'), json_type(json,'$.commandStages.record'),
      json_extract(json,'$.frozenPlan.lookup') from story join node on story.id=node.story`)
        .values(),
      [["true", "false", null, "object", "true", "direct"]],
    )
    assert.deepEqual(
      db
        .query(`select json_type(a.json,'$.model'), json_type(b.json,'$.ceiling')
      from agent_role a, budget b where a.role='builtin:narrator'`)
        .values(),
      [["object", "null"]],
    )
    assert.deepEqual(db.query("select chat from story where id=2").values(), [
      ['{"mode":"agent","window":{"ceiling":8000}}'],
    ])
    assert.deepEqual(db.query("select json from agent_role where role='builtin:author'").values(), [
      ['{"userAdditions":"长话短说"}'],
    ])
    const after = checkpointObject({
      id: "tea",
      title: "茶楼",
      pipeline: { lookup: true, record: true, offstage: false },
    })
    assert.deepEqual(
      db
        .query(`select json_type(c.json,'$.pipeline.record'), a.hash, b.body, b.byte_len
      from card c join anchor a on a.entity_id=c.id join blob b on b.hash=a.hash where a.kind='card'`)
        .values(),
      [["true", after.hash, after.body, after.size]],
    )
    // Both engines must also agree on the triggers installed by the migration.
    db.exec(`update card set json=json_set(json,'$.agents',json('[{"id":"guide","name":"Guide"}]'));
      insert into agent_role values('tea','guide','{"effort":"low"}');
      update card set json=json_set(json,'$.agents',json('[{"name":"Guide","id":"guide"}]'));`)
    assert.deepEqual(db.query("select role from agent_role where card='tea'").values(), [["guide"]])
    db.exec("update card set json=json_set(json,'$.agents[0].name','Other')")
    assert.deepEqual(db.query("select role from agent_role where card='tea'").values(), [])
  } finally {
    page.XMLHttpRequest = saved
  }
}

// The Go test answers each synchronous request with one JSON line from serveDB. Read to the newline even
// when a page of rows spans multiple pipe reads.
if (import.meta.main) {
  checkV48((body) => {
    writeSync(1, body + "\n")
    const chunks: Buffer[] = []
    for (;;) {
      const buffer = Buffer.alloc(8192)
      const n = readSync(0, buffer)
      if (!n) throw new Error("SQLite bridge closed")
      chunks.push(buffer.subarray(0, n))
      if (buffer[n - 1] === 10) return Buffer.concat(chunks).toString()
    }
  })
}
