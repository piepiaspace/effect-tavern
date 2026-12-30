import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { CardId, PackId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { decodeStoredLayer } from "@effect-tavern/runtime/src/layer.ts"
import { normalizedAsset } from "@effect-tavern/runtime/src/storage.ts"
import { validateTheater } from "@effect-tavern/runtime/src/theater.ts"
import { checkpointObject, checkpointValue } from "../src/checkpoint.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { unreachable } from "../src/sqlite-queries.ts"
import { latest, upgrade } from "../src/sqlite-schema.ts"
import { wired, withTempDir } from "./helpers.ts"
import { asked } from "./inspect-files.ts"
import { asV47, asV51 } from "./v34.ts"

const pair = (model: string) => ({ provider: "p", model })
/** What v51 makes of a role's own settings: the same on each of these works. */
const on = (works: readonly string[], own: object) => ({ works: Object.fromEntries(works.map((w) => [w, own])) })
const KEEPING = ["lookup", "record", "dreamPick", "dream", "product"]
const AUTHORING = ["chat", "compile", "sort", "review"]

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
      "builtin:narrator": on(["narrate", "polish"], { model: pair("pen"), hat: "pen" }),
      "builtin:worldkeeper": on(KEEPING, { model: pair("state") }),
      "builtin:author": on(AUTHORING, { model: pair("chat") }),
      "builtin:sweep": on(["title", "motifs", "product"], { model: pair("title") }),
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
      "builtin:narrator": on(["narrate", "polish"], { model: pair("same"), hat: "main" }),
      "builtin:worldkeeper": on(KEEPING, { hat: "second" }),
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
  const shared = [["builtin:author", JSON.stringify(on(AUTHORING, { userAdditions: "Be brief." }))]]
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
      assert.deepEqual(data.agents.list(), { "builtin:author": on(AUTHORING, { userAdditions: "direct" }) })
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
    asV51(db)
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
      "builtin:author": on(AUTHORING, { effort: "high" }),
      "builtin:worldkeeper": { ...on(KEEPING, { hat: "hat-1" }), packs: { recall: false } },
    })
    const mcp = JSON.parse(
      db.query<{ json: string }, [string]>("select json from external_mcp where id=?").get("lab")!.json,
    )
    assert.deepEqual(mcp, { url: "https://lab.example/mcp", off: ["echo"] })
  } finally {
    db.close()
  }
})

test("v51 gives each work what its role had, and a companion's asks to its product in every copy of its card", () =>
  withTempDir("agent-works-v50-", async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file, { create: true })
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV51(db)
    const product = {
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "Only the guide speaks." },
          { kind: "input", slot: "scene" },
          { kind: "additions" },
          { kind: "input", slot: "task" },
        ],
      },
      packs: [],
      completion: { kind: "json" },
      cadence: "oneshot",
      budget: {},
    }
    const guide = {
      id: "guide",
      name: "Guide",
      description: "Speaks for the guide.",
      knowledge: [],
      capabilities: [],
      works: { product },
    }
    const asks = { needs: ["structured"], prefers: ["tools"], cost: "economy" }
    /** The card as v50 had it (its companion follows a role and asks of its model) and as v51 has it. */
    const book = (title: string, old: boolean) => ({
      ...manuscript(true),
      title,
      agents: [
        old
          ? { ...guide, follows: "builtin:worldkeeper", model: asks }
          : { ...guide, works: { product: { ...product, demands: asks } } },
      ],
    })
    const [pin, head] = ["海上", "新章"].map((title) => blob(db, revision(book(title, true))))
    const role = blob(db, checkpointObject({ model: pair("pen") }))
    db.query("insert into card(id,title,json,updated) values ('book','海上',?,1)").run(
      JSON.stringify(book("海上", true)),
    )
    const settings = db.query("insert into agent_role(card,role,json) values (?,?,?)")
    const own = { model: pair("pen"), effort: "high", hat: "h", userAdditions: "慢一点" }
    settings.run("", "builtin:narrator", JSON.stringify({ ...own, packs: { narrate: false } }))
    settings.run("", "builtin:author", JSON.stringify({ ...own, knowledge: { "handbook/storage": "off" } }))
    settings.run("", "builtin:sweep", JSON.stringify({ hat: "h" }))
    settings.run("", "builtin:worldkeeper", JSON.stringify({ packs: { recall: false } }))
    settings.run("book", "guide", JSON.stringify(own))
    db.exec(`
      insert into anchor(id,kind,entity_id,is_pin,hash,created_at) values ('pin','card','book',1,'${pin}',1);
      insert into card_draft(id,card,base_card,base_hash,head_hash,summary,surface,created_at)
        values('d','book','book','${pin}','${head}','s','chat',1);
      insert into card_draft_step values('d',1,'${head}','s',1);
      insert into mutation_receipt(id,op,summary,target_kind,target_id,before_hash,after_hash,surface,created_at) values
        ('edit','drafts.open','s','card','book','${head}','${pin}','chat',1),
        ('role','config.apply','s','agent','builtin:narrator','${role}','${role}','chat',1);
      pragma user_version=50;`)
    db.close()

    const data = open(file)
    const raw = new Database(file, { readonly: true })
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], latest)
      const { hat: _hat, ...bare } = own
      const { hat: _none, ...hatless } = own
      assert.deepEqual(data.agents.list(), {
        "builtin:narrator": { ...on(["narrate", "polish"], own), packs: { narrate: false } },
        "builtin:author": {
          works: { chat: bare, compile: own, sort: own, review: own },
          knowledge: { "handbook/storage": "off" },
        },
        // a title was never worn a Hat for
        "builtin:sweep": on(["motifs", "product"], { hat: "h" }),
        "builtin:worldkeeper": { packs: { recall: false } },
        // the companion's settings came through its card's rewriting, less the Hat its prompt has no place for
        "card:book:guide": on(["product"], hatless),
      })
      // the card opens, whichever copy of it is read
      assert.deepEqual(data.cards.get(card), book("海上", false))
      const [now, next] = ["海上", "新章"].map((title) => revision(book(title, false)).hash)
      assert.deepEqual(raw.query("select hash from anchor where kind='card'").values(), [[now]])
      assert.deepEqual(raw.query("select base_hash,head_hash from card_draft").values(), [[now, next]])
      assert.deepEqual(raw.query("select hash from card_draft_step").values(), [[next]])
      assert.deepEqual(raw.query("select id,before_hash,after_hash from mutation_receipt").values(), [
        ["edit", next, now],
      ])
      for (const old of [pin, head]) assert.equal(data.writes.blob(old), undefined)
      const lib = library({ data })
      assert.deepEqual(
        wired(decodeCard({ id: card, ...(data.cards.get(card) as object) }).agents),
        book("海上", false).agents,
      )
      assert.equal(lib.checkpoints.get("card", card).standing.status, "clean")
      assert.deepEqual(raw.query("pragma foreign_key_check").all(), [])
    } finally {
      raw.close()
      data.close()
    }
  }))

test("v52 says postState on theaters that read the state, in every copy of a card, and leaves the others as they were", () =>
  withTempDir("theater-phase-v51-", async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file, { create: true })
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV51(db)
    const quiet = { id: "inner", text: "心声，{{user}} 不知。" }
    const pick = { type: "object", properties: { id: { type: "string", "x-catalog": "cg" } }, required: ["id"] }
    const reading = [
      { id: "late", text: "夜话", on: false, when: { all: [] } },
      { id: "cg", text: "插图", schema: { type: "array", items: pick } },
      { id: "tide", text: "潮位 {{ state.tide }}" },
      { id: "moor", text: "泊在 {{/boat/moor}}" },
    ]
    /** The card as v51 had it, and as v52 has it. */
    const book = (title: string, old: boolean) => ({
      ...manuscript(true),
      title,
      catalogs: [{ id: "cg", items: [{ id: "pier" }] }],
      theaters: [quiet, ...reading.map((t) => (old ? t : { ...t, inputPhase: "postState" }))],
    })
    const plain = CardId.make("plain")
    const plainBody = { ...manuscript(true), theaters: [quiet] }
    const [pin, head] = ["海上", "新章"].map((title) => blob(db, revision(book(title, true))))
    const kept = blob(db, checkpointObject(checkpointValue("card", { id: plain, ...plainBody })))
    const insert = db.query("insert into card(id,title,json,updated) values (?,'海上',?,1)")
    insert.run(card, JSON.stringify(book("海上", true)))
    insert.run(plain, JSON.stringify(plainBody))
    const packs = db.query("select id,hash from anchor where kind='pack'").values()
    db.exec(`
      insert into anchor(id,kind,entity_id,is_pin,hash,created_at) values
        ('pin','card','book',1,'${pin}',1),('plain','card','plain',1,'${kept}',1);
      insert into card_draft(id,card,base_card,base_hash,head_hash,summary,surface,created_at)
        values('d','book','book','${pin}','${head}','s','chat',1);
      insert into card_draft_step values('d',1,'${head}','s',1);
      insert into mutation_receipt(id,op,summary,target_kind,target_id,before_hash,after_hash,surface,created_at)
        values('edit','drafts.open','s','card','book','${head}','${pin}','chat',1);
      pragma user_version=51;`)
    db.close()

    const data = open(file)
    const raw = new Database(file, { readonly: true })
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], latest)
      assert.deepEqual(data.cards.get(card), book("海上", false))
      assert.deepEqual(data.cards.get(plain), plainBody)
      assert.deepEqual(raw.query("select id from card where id='book' and bytes!=length(cast(json as blob))").all(), [])
      const [now, next] = ["海上", "新章"].map((title) => revision(book(title, false)).hash)
      assert.deepEqual(raw.query("select id,hash from anchor where kind='card' order by id").values(), [
        ["pin", now],
        ["plain", kept],
      ])
      assert.deepEqual(raw.query("select id,hash from anchor where kind='pack'").values(), packs)
      assert.deepEqual(raw.query("select base_hash,head_hash from card_draft").values(), [[now, next]])
      assert.deepEqual(raw.query("select hash from card_draft_step").values(), [[next]])
      assert.deepEqual(raw.query("select before_hash,after_hash from mutation_receipt").values(), [[next, now]])
      for (const old of [pin, head]) assert.equal(data.writes.blob(old), undefined)
      const lib = library({ data })
      for (const id of [card, plain]) assert.equal(lib.checkpoints.get("card", id).standing.status, "clean")
      // every theater is one a card may declare today
      const { theaters = [] } = decodeCard({ id: card, ...(data.cards.get(card) as object) })
      assert.equal(theaters.length, 5)
      for (const t of theaters) assert.doesNotThrow(() => validateTheater(t))
      assert.deepEqual(raw.query("pragma foreign_key_check").all(), [])
      assert.deepEqual(raw.query(`select hash from blob where ${unreachable}`).all(), [])
    } finally {
      raw.close()
      data.close()
    }
  }))

test("v52 leaves a pack's theaters what a pack can hold, in every copy, and keeps what older turns show by their text", () =>
  withTempDir("pack-theater-v51-", async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file, { create: true })
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV51(db)
    const ink = PackId.make("ink")
    const inner = { id: "inner", text: "心声，{{user}} 不知。" }
    const pick = { type: "string", "x-catalog": "cg" }
    const reading = [
      { id: "late", text: "夜话", when: { all: [] }, agentRef: "guide" },
      { id: "cg", text: "插图", agentRef: "builtin:sweep", schema: { type: "array", items: pick } },
      { id: "tide", text: "潮位 {{ state.tide }}，泊在 {{/boat/moor}}。", agentRef: "builtin:narrator" },
    ]
    const clean = [
      { id: "late", text: "夜话" },
      { id: "cg", text: "插图", agentRef: "builtin:sweep", schema: { type: "array", items: { type: "string" } } },
      { id: "tide", text: "潮位 ，泊在 。" },
    ]
    const book = (name: string, old: boolean) => ({ id: ink, name, theaters: [inner, ...(old ? reading : clean)] })
    const kept = (value: object) => checkpointObject(normalizedAsset("pack", value))
    const [pin, edit] = ["墨", "新墨"].map((name) => blob(db, kept(book(name, true))))
    db.query("insert into pack(id,name,json) values (?,'墨',?)").run(ink, JSON.stringify(book("墨", true)))
    const picture = "f".repeat(64)
    db.exec(`
      insert into anchor(id,kind,entity_id,is_pin,hash,created_at) values('ink-pin','pack','ink',1,'${pin}',1);
      insert into mutation_receipt(id,op,summary,target_kind,target_id,before_hash,after_hash,surface,created_at)
        values('edit','packs.put','s','pack','ink','${edit}','${pin}','chat',1);
      insert into story(id,card,updated) values(1,'ferry',1);
      insert into node(story,id,json) values(1,0,'{"reply":[{"type":"text","text":"![](/__media/${picture}.png)"}]}');
      insert into media_blob(hash,ext,mime,byte_len,created_at) values('${picture}','png','image/png',4,1);
      insert into node_media(story,node,hash) values(1,0,'${picture}');`)
    db.close()

    const data = open(file)
    const raw = new Database(file)
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], latest)
      const stored = JSON.parse(raw.query("select json from pack where id='ink'").values()[0][0] as string)
      assert.deepEqual(stored, book("墨", false))
      assert.doesNotThrow(() => decodeStoredLayer(stored))
      const [now, next] = ["墨", "新墨"].map((name) => kept(book(name, false)).hash)
      assert.deepEqual(raw.query("select hash from anchor where id='ink-pin'").values(), [[now]])
      assert.deepEqual(raw.query("select before_hash,after_hash from mutation_receipt").values(), [[next, now]])
      for (const old of [pin, edit]) assert.equal(data.writes.blob(old), undefined)
      const lib = library({ data })
      assert.equal(lib.checkpoints.get("pack", ink).standing.status, "clean")

      assert.deepEqual(raw.query("select story,node,hash from legacy_node_media").values(), [[1, 0, picture]])
      assert.deepEqual(raw.query("select * from node_media").values(), [])
      const story = StoryId.make(1)
      assert.equal(data.stories.list(undefined, story)[0].mediaAgents, null)
      assert.deepEqual(raw.query("pragma foreign_key_check").all(), [])
      assert.deepEqual(raw.query(`select hash from blob where ${unreachable}`).all(), [])
      data.stories.del(story)
      assert.deepEqual(raw.query("select hash from media_blob").values(), [])
    } finally {
      raw.close()
      data.close()
    }
  }))

test("v52 dev libraries upgrade cleanly to v53 with legacy_node_media, story.media_agents and stamped generatedMedia itemIds", () =>
  withTempDir("dev-v52-to-v53-", async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file, { create: true })
    db.exec("pragma foreign_keys=on")
    upgrade(db, 0)
    asV51(db)
    const pic = "a".repeat(64)
    const oldPic = "b".repeat(64)
    db.exec(`
      insert into story(id,card,updated) values(1,'ferry',1);
      insert into media_blob(hash,ext,mime,byte_len,created_at) values
        ('${pic}','png','image/png',4,1),('${oldPic}','png','image/png',4,1);
      insert into node(story,id,json) values
        (1,0,'{"reply":[{"type":"text","text":"![](/__media/${oldPic}.png)"}]}'),
        (1,1,'{"reply":[{"type":"text","text":"scene"}],"generatedMedia":{"illustrations":[{"agent":"companion:illustrator","hash":"${pic}","ext":"png","mime":"image/png","afterParagraph":1}]}}');
      insert into node_media(story,node,hash) values (1,0,'${oldPic}'),(1,1,'${pic}');
      pragma user_version=52;`)
    db.close()

    const data = open(file)
    const raw = new Database(file)
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], 53)
      assert.deepEqual(raw.query("select story,node,hash from legacy_node_media").values(), [[1, 0, oldPic]])
      assert.deepEqual(raw.query("select story,node,hash from node_media").values(), [[1, 1, pic]])
      const node1 = JSON.parse(raw.query("select json from node where story=1 and id=1").values()[0][0] as string)
      assert.equal(node1.generatedMedia.illustrations[0].itemId, "v52-1-1-1")
      assert.equal(data.stories.list(undefined, StoryId.make(1))[0].mediaAgents, null)
    } finally {
      raw.close()
      data.close()
    }
  }))
