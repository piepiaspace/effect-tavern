// The same page code runs over bun:sqlite (upgrade.test.ts) and the app's serveDB (upgrade_test.go).
import assert from "node:assert/strict"
import { readSync, writeSync } from "node:fs"
import type { Database } from "bun:sqlite"
import { checkpointObject } from "../../server/src/checkpoint.ts"
import { upgrade } from "../../server/src/sqlite-schema.ts"
import { asV47, asV51 } from "../../server/test/v34.ts"
import { Database as PageDatabase } from "../web/sqlite.ts"

/** The requests of v51 (6), v52 (12: foreign_keys off/on + rebuild + StoryChoices snapshot), and v53 (3). */
export const CARDS_MOVED = ["exec", "exec", "rows", "run", "exec", "exec"]
export const V52_MOVED = ["exec", "exec", "exec", "rows", "run", "exec", "rows", "run", "exec", "rows", "exec", "exec"]
export const V53_MOVED = ["exec", "exec", "exec"]

/** A companion as v50 had it, following another role. */
const part = { kind: "hat" }
const old = {
  id: "guide",
  name: "Guide",
  follows: "builtin:worldkeeper",
  model: { needs: ["tools"], prefers: ["prefill"], cost: "economy" },
  works: { product: { prompt: { parts: [part] }, demands: { needs: ["structured"], cost: "quality" } } },
}
/** One theater that reads the state and one that does not, as v51 had them and as v52 has them. */
const inner = { id: "inner", text: "心声" }
const tide = { id: "tide", text: "潮位 {{state.tide}}" }
const theaters = [{ ...inner, agentRef: "guide" }, tide]
const phased = [inner, { ...tide, inputPhase: "postState" }]
/** A pack's theaters as v51 took them, reading what no pack has and written by a role of their choice, and as v52 has them. */
const packed = [
  inner,
  { ...tide, when: { all: [] }, agentRef: "guide" },
  {
    id: "pick",
    text: "插图",
    agentRef: "builtin:sweep",
    schema: { type: "array", items: { type: "string", "x-catalog": "cg" } },
  },
]
const unread = [
  inner,
  { id: "tide", text: "潮位 " },
  { id: "pick", text: "插图", schema: { type: "array", items: { type: "string" } } },
]
const PICTURE = "f".repeat(64)
const rows = (db: Database, sql: string) =>
  db
    .query<{ key: string; json: string }, []>(sql)
    .all()
    .map(({ key, json }) => [key, JSON.parse(json)])

/** v50 through v52 on a library with every shape the two steps move. Expects the bridge's own `modes`, emptied before it. */
function checkV52(db: Database, modes: string[]) {
  asV51(db)
  // Update tea's story row to have v51 pack/policy/local metadata so v52 migrates a populated story row too.
  db.exec(`update story set persona=null, yields=0, pack='ink', policy='{"dream":false}' where id=1;
    insert into local(card,json) values ('tea','{"id":"local","name":"tea","card":"tea","names":{"char":"掌柜"},"persona":"gone","tags":["keep"]}');`)
  db.query("insert into pack(id,name,json) values ('ink','Ink',?)").run(
    JSON.stringify({
      entries: [
        { id: "pov.first", tag: "perspective", text: "第一人称", enabled: false },
        { id: "pov.second", tag: "perspective", text: "第二人称", enabled: true },
      ],
      theaters: packed,
    }),
  )
  db.exec(`insert into media_blob(hash,ext,mime,byte_len,created_at) values ('${PICTURE}','png','image/png',4,1);
    insert into node_media(story,node,hash) values (1,1,'${PICTURE}')`)
  const pin = checkpointObject({ id: "ferry", title: "Ferry", agents: [old], theaters })
  db.query("insert into card(id,title,json,updated) values ('ferry','Ferry',?,1)").run(
    JSON.stringify({ title: "Ferry", agents: [old], theaters }),
  )
  db.query("insert into blob(hash,encoding,body,byte_len,created_at) values (?,'utf8',?,?,1)").run(
    pin.hash,
    pin.body,
    pin.size,
  )
  db.query("insert into anchor(id,kind,entity_id,is_pin,hash,created_at) values ('ferry','card','ferry',1,?,1)").run(
    pin.hash,
  )
  const model = { provider: "p", model: "m" }
  // both engines must also agree on the triggers v48 installed
  db.exec(`update card set json=json_set(json,'$.agents',json('[{"id":"guide","name":"Guide"}]')) where id='tea';
    insert into agent_role values('tea','guide','{"effort":"low"}');
    update card set json=json_set(json,'$.agents',json('[{"name":"Guide","id":"guide"}]')) where id='tea';`)
  assert.deepEqual(db.query("select role from agent_role where card='tea'").values(), [["guide"]])
  db.exec("update card set json=json_set(json,'$.agents[0].name','Other') where id='tea'")
  assert.deepEqual(db.query("select role from agent_role where card='tea'").values(), [])
  // the triggers' stand-in for a companion has no works, which no saved card is without
  db.exec("update card set json=json_remove(json,'$.agents') where id='tea'; delete from agent_role")
  const role = db.query("insert into agent_role(card,role,json) values (?,?,?)")
  role.run("", "builtin:narrator", JSON.stringify({ model, hat: "h", packs: { skills: false } }))
  role.run("", "builtin:sweep", JSON.stringify({ effort: "low", hat: "h", userAdditions: "短些" }))
  role.run("ferry", "guide", JSON.stringify({ model, hat: "h", userAdditions: "轻声" }))
  db.query("insert into decision(id,json) values (1,?)").run(
    JSON.stringify({ enabled: true, driver: "typesafe", model: "jev-latest", secret: "k1" }),
  )
  db.exec("insert into secret values ('k1', 'K', '{}'); pragma user_version = 50")
  modes.length = 0
  upgrade(db, 50)
  assert.deepEqual(modes, [...CARDS_MOVED, ...V52_MOVED, ...V53_MOVED])
  assert.deepEqual(db.query("pragma user_version").values(), [[53]])
  assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
  assert.deepEqual(rows(db, "select id as key, json from decision_provider"), [
    ["decision-default", { enabled: true, format: "systemone", models: ["jev-latest"], secret: "k1" }],
  ])
  assert.deepEqual(db.query("select provider, model from decision_active").values(), [
    ["decision-default", "jev-latest"],
  ])
  assert.deepEqual(rows(db, "select role as key, json from agent_role order by role"), [
    [
      "builtin:narrator",
      { works: { narrate: { model, hat: "h" }, polish: { model, hat: "h" } }, packs: { skills: false } },
    ],
    [
      "builtin:sweep",
      {
        works: {
          title: { effort: "low", userAdditions: "短些" },
          motifs: { effort: "low", hat: "h", userAdditions: "短些" },
        },
      },
    ],
  ])
  assert.deepEqual(rows(db, "select id as key, json from card where id='ferry'"), [
    ["ferry", { title: "Ferry", theaters: phased }],
  ])
  assert.deepEqual(rows(db, "select id as key, json from pack where id='ink'"), [
    [
      "ink",
      {
        entries: [
          { id: "pov.first", tag: "perspective", text: "第一人称", enabled: false },
          { id: "pov.second", tag: "perspective", text: "第二人称", enabled: true },
        ],
        theaters: unread,
      },
    ],
  ])
  assert.deepEqual(rows(db, "select id as key, choices as json from story where id=1"), [
    [
      1,
      {
        persona: { kind: "none" },
        names: { char: "掌柜" },
        palette: { perspective: "pov.second" },
        products: { "ink:inner": "auto", "ink:tide": "auto", "ink:pick": "auto" },
      },
    ],
  ])
  assert.deepEqual(rows(db, "select card as key, json from local where card='tea'"), [
    ["tea", { id: "local", name: "tea", card: "tea", tags: ["keep"] }],
  ])
  assert.deepEqual(db.query("select story,node,hash from node_media").values(), [[1, 1, PICTURE]])
  const moved = checkpointObject({ id: "ferry", title: "Ferry", theaters: phased })
  assert.deepEqual(
    db
      .query("select a.hash, b.body, b.byte_len from anchor a join blob b on b.hash=a.hash where a.id='ferry'")
      .values(),
    [[moved.hash, moved.body, moved.size]],
  )
  assert.deepEqual(db.query("select count(*) from blob where hash=?").values(pin.hash), [[0]])
}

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
    // times on a library with no saved themes (begin, create, look for the old tables, commit), v51 and v52 cross 6 each.
    const v50 = ["exec", "exec", "rows", "exec"]
    assert.deepEqual(modes, [
      "exec",
      "exec",
      "rows",
      "run",
      "exec",
      "exec",
      "exec",
      "exec",
      "exec",
      ...v50,
      ...CARDS_MOVED,
      ...V52_MOVED,
      ...V53_MOVED,
    ])
    assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
    assert.deepEqual(
      db
        .query(`select json_type(choices,'$.persona'), json_type(json,'$.commandStages'),
      json_type(json,'$.commandStages.record'), json_extract(json,'$.frozenPlan.lookup')
      from story join node on story.id=node.story`)
        .values(),
      [["object", "object", "true", "direct"]],
    )
    assert.deepEqual(
      db
        .query(`select json_type(a.json,'$.works.narrate.model'), json_type(b.json,'$.ceiling')
      from agent_role a, budget b where a.role='builtin:narrator'`)
        .values(),
      [["object", "null"]],
    )
    assert.deepEqual(db.query("select chat from story where id=2").values(), [
      ['{"mode":"agent","window":{"ceiling":8000}}'],
    ])
    assert.deepEqual(db.query("select json from agent_role where role='builtin:author'").values(), [
      [
        JSON.stringify({
          works: Object.fromEntries(
            ["chat", "compile", "sort", "review"].map((work) => [work, { userAdditions: "长话短说" }]),
          ),
        }),
      ],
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
    checkV52(db, modes)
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
