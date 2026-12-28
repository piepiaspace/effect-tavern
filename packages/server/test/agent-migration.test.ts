import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { checkpointObject, checkpointValue } from "../src/checkpoint.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { unreachable } from "../src/sqlite-queries.ts"
import { latest, upgrade } from "../src/sqlite-schema.ts"
import { withTempDir } from "./helpers.ts"
import { asked } from "./inspect-files.ts"
import { asV47 } from "./v34.ts"

const pair = (model: string) => ({ provider: "p", model })

test("v48 keeps the effective narrate and record routes, chat default and title pair. Dormant Hat overrides stay off", () => {
  const migrate = (routing: object) => {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      asV47(db)
      db.query("insert into routing values (1,?)").run(JSON.stringify(routing))
      upgrade(db, 47)
      const rows = db.query<{ role: string; json: string }, []>("select role,json from agent_role where card=''").all()
      return Object.fromEntries(rows.map(({ role, json }) => [role, JSON.parse(json)]))
    } finally {
      db.close()
    }
  }
  assert.deepEqual(
    migrate({
      default: pair("chat"),
      secondary: pair("title"),
      hat: "main",
      secondaryHat: "second",
      stages: { narrate: pair("pen"), record: pair("state"), author: pair("other"), polish: pair("other") },
      stageHats: { narrate: "pen", record: null, lookup: "other", author: "other" },
    }),
    {
      "builtin:narrator": { model: pair("pen"), hat: "pen" },
      "builtin:worldkeeper": { model: pair("state") },
      "builtin:author": { model: pair("chat") },
      "builtin:sweep": { model: pair("title") },
    },
  )
  assert.deepEqual(
    migrate({
      default: pair("same"),
      secondary: pair("same"),
      hat: "main",
      secondaryHat: "second",
      stageHats: { narrate: "dormant", record: null },
    }),
    {
      "builtin:narrator": { model: pair("same"), hat: "main" },
      "builtin:worldkeeper": { hat: "second" },
    },
  )
  // A stage that wore none is a role with no Hat, and a role with nothing set has no row.
  assert.deepEqual(migrate({ hat: "main", secondaryHat: null, stages: {}, stageHats: { narrate: null } }), {})
  assert.deepEqual(migrate({ budget: { ceiling: null }, stageHats: { record: "dormant" } }), {})
})

test("v48 gives Author the instruction every Agent chat shares, drops ones that differ, and raises no permission", () => {
  const model = pair("own")
  const window = { ceiling: 8000 }
  const migrate = (...prompts: (string | undefined)[]) => {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      asV47(db)
      const add = (chat: object) =>
        db.query("insert into story(kind,chat,updated) values ('chat',?,1)").run(JSON.stringify(chat))
      for (const agentPrompt of prompts)
        add({
          mode: "agent",
          model,
          window,
          autoApply: true,
          effort: "high",
          sampling: { temperature: 1 },
          externalMcp: ["lab"],
          ...(agentPrompt && { agentPrompt }),
        })
      const play = { systemPrompt: "play", effort: "low", sampling: { topP: 0.5 } }
      add({ ...play, agentPrompt: "left behind", autoApply: true })
      upgrade(db, 47)
      const chats = db.query("select chat from story order by id").values()
      const settings = chats.map(([chat]) => JSON.parse(String(chat)))
      assert.deepEqual(settings, [...prompts.map(() => ({ mode: "agent", model, window })), play])
      return db.query("select role,json from agent_role").values()
    } finally {
      db.close()
    }
  }
  const shared = [["builtin:author", JSON.stringify({ userAdditions: "Be brief." })]]
  assert.deepEqual(migrate("Be brief.", undefined, "Be brief."), shared)
  assert.deepEqual(migrate("Be brief.", "Be thorough."), [])
  assert.deepEqual(migrate(undefined), [])
})

const card = CardId.make("book")
const externalMcp = [{ serverId: "tools" }]
const manuscript = (mode: string | boolean) => ({
  title: "海上",
  fiction: [{ id: "line", text: "direct" }],
  greetings: [],
  lore: [],
  guard: [],
  pipeline: { record: mode, lookup: true, dream: false, ...(typeof mode === "string" && { externalMcp }) },
  storybook: {
    knots: [
      {
        id: "port",
        kind: "start",
        title: "港",
        brief: "agent",
        diverts: [{ to: "sea" }],
        pipeline: { narrate: mode, polish: false, ...(typeof mode === "string" && { externalMcp }) },
      },
      { id: "sea", kind: "end", title: "海", brief: "direct" },
    ],
  },
})
const revision = (body: object) => checkpointObject(checkpointValue("card", { id: card, ...body }))
const blob = (db: Database, o: ReturnType<typeof checkpointObject>) => {
  db.query("insert into blob(hash,encoding,body,byte_len,created_at) values (?,'utf8',?,?,1)").run(
    o.hash,
    o.body,
    o.size,
  )
  return o.hash
}

test("v48 moves every card reference together, deduplicates equal revisions and keeps historical evidence", () =>
  withTempDir("agent-roles-v47-", async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file, { create: true })
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV47(db)
    const pin = blob(db, revision(manuscript("agent")))
    const named = blob(db, revision(manuscript("direct")))
    const step = blob(db, revision({ ...manuscript("direct"), title: "旧章" }))
    const head = blob(db, revision({ ...manuscript("agent"), title: "新章" }))
    const routing = blob(db, checkpointObject({ budget: { ceiling: 8000 } }))
    const shared = blob(db, checkpointObject({}))
    const chat = { mode: "agent", agentPrompt: "direct", autoApply: true }
    const run = { mode: "agent", externalMcp: ["tools"] }
    const frozenPlan = {
      lookup: "agent",
      record: "direct",
      offstage: false,
      externalMcp: [{ serverId: "tools", stages: ["lookup"], tools: ["read"], configRevision: "old" }],
    }
    const policy = { lookup: "agent", record: "direct", dream: true, offstage: false, externalMcp }
    db.query("insert into card(id,title,json,updated) values ('book','海上',?,1)").run(
      JSON.stringify(manuscript("agent")),
    )
    db.query("insert into story(id,card,policy,updated) values (1,'book',?,1)").run(JSON.stringify(policy))
    db.query("insert into story(id,kind,chat,updated) values (2,'chat',?,1)").run(
      JSON.stringify({ ...chat, externalMcp: ["tools"] }),
    )
    db.query("insert into node(story,id,json) values (1,1,?),(2,1,?)").run(
      JSON.stringify({ commandStages: policy, frozenPlan }),
      JSON.stringify({ run }),
    )
    db.exec(`
      insert into routing values(1,'{"budget":{"ceiling":8000}}');
      insert into anchor(id,kind,entity_id,name,is_pin,hash,created_at) values
        ('pin','card','book',null,1,'${pin}',1),('a','card','book','second',0,'${named}',2);
      insert into card_draft(id,card,base_card,base_hash,head_hash,summary,surface,created_at)
        values('d','book','book','${pin}','${head}','s','chat',1);
      insert into card_draft_step values('d',1,'${step}','s',1);
      insert into mutation_receipt(id,op,summary,target_kind,target_id,before_hash,after_hash,surface,created_at) values
        ('edit','drafts.open','s','card','book','${step}','${named}','chat',1),
        ('gone','config.apply','s','routing','routing','${shared}','${routing}','chat',1);
      insert into attachment_ref values(1,1,'${shared}');
      insert into tool_ref values(2,1,'${named}');
      insert into agent_checkpoint values(2,1,'run',0,'{"mode":"agent"}');`)
    db.close()
    assert.equal((await asked(dir, file)).version, 47)

    const data = open(file)
    const raw = new Database(file, { readonly: true })
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], latest)
      assert.equal((await asked(dir, file)).version, latest)
      assert.deepEqual(raw.query("select name from sqlite_master where name='routing'").all(), [])
      assert.deepEqual(data.budget.read(), { ceiling: 8000 })
      assert.deepEqual(data.agents.list(), { "builtin:author": { userAdditions: "direct" } })
      const switches = { lookup: true, record: true, dream: true, offstage: false }
      assert.deepEqual(data.stories.get(StoryId.make(1))?.policy, switches)
      const read = (sql: string) => JSON.parse(String(raw.query(sql).values()[0][0]))
      assert.deepEqual(read("select chat from story where id=2"), { mode: "agent" })
      assert.deepEqual(read("select json from node where story=1"), { commandStages: switches, frozenPlan })
      assert.deepEqual(read("select json from node where story=2"), { run })
      assert.deepEqual(read("select json from agent_checkpoint"), { mode: "agent" })
      assert.deepEqual(data.cards.get(card), manuscript(true))
      assert.deepEqual(raw.query("select id from card where bytes!=length(cast(json as blob))").all(), [])
      const clean = revision(manuscript(true)).hash
      const prior = revision({ ...manuscript(true), title: "旧章" }).hash
      const current = revision({ ...manuscript(true), title: "新章" }).hash
      assert.deepEqual(raw.query("select hash from anchor where kind='card'").values(), [[clean], [clean]])
      assert.deepEqual(raw.query("select base_hash, head_hash from card_draft").values(), [[clean, current]])
      assert.deepEqual(raw.query("select hash from card_draft_step").values(), [[prior]])
      assert.deepEqual(raw.query("select id,before_hash,after_hash from mutation_receipt").values(), [
        ["edit", prior, clean],
      ])
      for (const old of [pin, head, step, routing]) assert.equal(data.writes.blob(old), undefined)
      assert.deepEqual(data.writes.blob(shared), {})
      assert.deepEqual(data.writes.blob(named), JSON.parse(revision(manuscript("direct")).body))
      const lib = library({ data })
      assert.equal(lib.checkpoints.get("card", card).standing.status, "clean")
      lib.cards.save(card, { ...lib.cards.get(card), title: "改" }, clean)
      const restored = lib.checkpoints.restoreAnchor("card", card, "a", lib.cards.whole(card).rev)
      assert.equal(restored.standing.status, "clean")
      assert.equal(restored.rev, clean)
      assert.deepEqual(raw.query("pragma foreign_key_check").all(), [])
      assert.deepEqual(raw.query(`select hash from blob where ${unreachable}`).all(), [])
    } finally {
      raw.close()
      data.close()
    }
  }))

test("v49 strips role permission, required pack overrides (workshop/external), and external MCP trusted", () => {
  const db = new Database(":memory:")
  try {
    upgrade(db, 0)
    db.exec("pragma user_version = 48")
    db.query("insert into agent_role(card,role,json) values ('',?,?)").run(
      "builtin:author",
      JSON.stringify({ permission: "admin", packs: { workshop: false, external: true }, effort: "high" }),
    )
    db.query("insert into agent_role(card,role,json) values ('',?,?)").run(
      "builtin:narrator",
      JSON.stringify({ permission: "readonly", hat: { kind: "none" }, packs: { external: false } }),
    )
    db.query("insert into agent_role(card,role,json) values ('',?,?)").run(
      "builtin:worldkeeper",
      JSON.stringify({ hat: { kind: "use", id: "hat-1" }, packs: { external: false, recall: false } }),
    )
    db.query("insert into external_mcp(id,name,json) values (?,?,?)").run(
      "lab",
      "Lab",
      JSON.stringify({ url: "https://lab.example/mcp", trusted: true, off: ["echo"] }),
    )
    upgrade(db, 48)
    assert.equal(db.query<{ user_version: number }, []>("pragma user_version").get()?.user_version, latest)
    const roles = Object.fromEntries(
      db
        .query<{ role: string; json: string }, []>("select role,json from agent_role where card=''")
        .all()
        .map(({ role, json }) => [role, JSON.parse(json)]),
    )
    assert.deepEqual(roles, {
      "builtin:author": { effort: "high" },
      "builtin:worldkeeper": { hat: "hat-1", packs: { recall: false } },
    })
    const mcp = JSON.parse(
      db.query<{ json: string }, [string]>("select json from external_mcp where id=?").get("lab")!.json,
    )
    assert.deepEqual(mcp, { url: "https://lab.example/mcp", off: ["echo"] })
  } finally {
    db.close()
  }
})
