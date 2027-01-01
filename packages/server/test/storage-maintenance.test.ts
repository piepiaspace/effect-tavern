// Structural regression tests for incremental SQLite maintenance:
// - GET /receipts O(1) batched blob & target reads + indexed receipt/draft queries
// - Unchanged story amend: 0 releasedHashes, 0 node_text/FTS rewrites, 0 note_ref writes, 0 incremental_vacuum
// - Explicit readBatch (direct single-step / deferred multi-step) vs write batch (immediate) & scoped blob GC
// - v39 -> v40 migration: call_story_seq index, card.bytes & card.world without reading card.json, story.first_input
// - Config-domain invalidation version counter + cold chat open deduplication
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { fake } from "@effect-tavern/provider"
import type { NoteDeltaOp } from "@effect-tavern/runtime/src/context-engine/notes.ts"
import { CardId, NodeId, PackId, PersonaId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { chat as chatCard } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { batch, readBatch, rows } from "../src/sqlite-batch.ts"
import { latest } from "../src/sqlite-schema.ts"
import { tavern } from "../src/tavern.ts"
import { collect, withTempDir } from "./helpers.ts"
import { asV43 } from "./v34.ts"

const captureSql = <A>(f: () => A): { result: A; queries: string[]; execs: string[] } => {
  const queries: string[] = []
  const execs: string[] = []
  // oxlint-disable-next-line typescript/unbound-method -- saved to wrap Database.prototype.query in a temporary spy and restore it.
  const origQuery = Database.prototype.query
  // oxlint-disable-next-line typescript/unbound-method -- saved to wrap Database.prototype.exec in a temporary spy and restore it.
  const origExec = Database.prototype.exec
  Database.prototype.query = new Proxy(origQuery, {
    apply(target, db, args: [string]) {
      queries.push(args[0])
      return Reflect.apply(target, db, args)
    },
  })
  Database.prototype.exec = function (sql: string, ...rest: unknown[]) {
    execs.push(sql)
    return origExec.call(this, sql, ...(rest as []))
  }
  try {
    return { result: f(), queries, execs }
  } finally {
    Database.prototype.query = origQuery
    Database.prototype.exec = origExec
  }
}

const captureSqlAsync = async <A>(f: () => Promise<A>): Promise<{ result: A; queries: string[]; execs: string[] }> => {
  const queries: string[] = []
  const execs: string[] = []
  // oxlint-disable-next-line typescript/unbound-method -- saved to wrap Database.prototype.query in a temporary spy and restore it.
  const origQuery = Database.prototype.query
  // oxlint-disable-next-line typescript/unbound-method -- saved to wrap Database.prototype.exec in a temporary spy and restore it.
  const origExec = Database.prototype.exec
  Database.prototype.query = new Proxy(origQuery, {
    apply(target, db, args: [string]) {
      queries.push(args[0])
      return Reflect.apply(target, db, args)
    },
  })
  Database.prototype.exec = function (sql: string, ...rest: unknown[]) {
    execs.push(sql)
    return origExec.call(this, sql, ...(rest as []))
  }
  try {
    return { result: await f(), queries, execs }
  } finally {
    Database.prototype.query = origQuery
    Database.prototype.exec = origExec
  }
}

test("GET /receipts with 30 receipts targeting 1 card executes O(1) blob and target reads and uses indexes", async () => {
  await withTempDir("tavern-receipts-batch-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    try {
      const { lib, handler } = tavern({ data })
      lib.cards.install(
        {
          id: "lantern",
          title: "Lantern 0",
          fiction: [{ id: "f1", text: "She keeps the lamp." }],
          greetings: [],
          lore: [],
          guard: [],
        },
        { via: "workshop" },
      )
      const call = async (method: string, path: string, body?: unknown) => {
        const r = await handler(
          new Request(`http://127.0.0.1:7777${path}`, {
            method,
            ...(body !== undefined && { body: JSON.stringify(body) }),
          }),
        )
        return { status: r.status, body: (await r.json()) as Record<string, unknown> }
      }
      const initial = await call("POST", "/capabilities/cards.read", { card: "lantern" })
      assert.equal(initial.status, 200)
      let rev = initial.body["revision"] as string
      for (let i = 1; i <= 30; i++) {
        const drafted = await call("POST", "/capabilities/cards.draft", {
          edit: {
            card: "lantern",
            revision: rev,
            set: [{ path: "/title", value: `Lantern ${i}` }],
          },
          summary: `Rename ${i}`,
        })
        assert.equal(drafted.status, 200, JSON.stringify(drafted.body))
        const draftId = (drafted.body["draft"] as { id: string }).id
        const opened = await call("POST", `/drafts/${draftId}/open`)
        assert.equal(opened.status, 200, JSON.stringify(opened.body))
        const receipt = (opened.body["receipt"] as { receipt: { afterHash: string } }).receipt
        rev = receipt.afterHash
      }

      const { result: listed, queries } = await captureSqlAsync(() => call("GET", "/receipts?target=card/lantern"))
      assert.equal(listed.status, 200)
      const receipts = listed.body["receipts"] as { standing: string; changes: { path: string }[] }[]
      assert.equal(receipts.length, 30)
      assert.equal(receipts[0].standing, "undoable")
      assert.equal(receipts.filter((r) => r.standing === "conflict").length, 29)
      assert.ok(receipts.every((r) => r.changes.some((c) => c.path === "/title")))
      // 1 receipt list query + 1 batched blob query + 1 deduplicated card target read = 3 queries (O(1), not 91!)
      assert.ok(
        queries.length <= 4,
        `expected <= 4 SQL queries for 30 receipts, got ${queries.length}:\n${queries.join("\n")}`,
      )
      assert.equal(queries.filter((q) => /from blob/i.test(q)).length, 1, "expected exactly 1 batched blob query")
      assert.equal(
        queries.filter((q) => /from card/i.test(q)).length,
        1,
        "expected exactly 1 deduplicated card target read",
      )

      // Verify static SQL variants use their covering indexes instead of full table scans.
      const raw = new Database(file, { readonly: true })
      try {
        const plan = (sql: string, ...params: (string | number)[]) =>
          (raw.query(`explain query plan ${sql}`).all(...params) as { detail: string }[])
            .map((r) => r.detail)
            .join(" | ")
        assert.match(
          plan(
            "select * from mutation_receipt where target_kind = ?1 and target_id = ?2 order by created_at desc, rowid desc limit ?3",
            "card",
            "lantern",
            50,
          ),
          /USING INDEX mutation_receipt_target/,
        )
        assert.match(
          plan(
            "select * from mutation_receipt where conversation = ?1 order by created_at desc, rowid desc limit ?2",
            1,
            50,
          ),
          /USING INDEX mutation_receipt_conversation/,
        )
        assert.match(
          plan("select * from card_draft where conversation = ?1 order by created_at desc, rowid desc limit ?2", 1, 50),
          /USING INDEX card_draft_conversation/,
        )
      } finally {
        raw.close()
      }
    } finally {
      data.close()
    }
  })
})

interface StoryNode extends L.Noded {
  input?: { text: string }
  reply?: { type: string; text: string }[]
  noteOps?: readonly NoteDeltaOp[]
  meta?: string
}

test("unchanged story amend skips releasedHashes, node_text/FTS rewrites, note_ref writes, and incremental_vacuum", () =>
  withTempDir("tavern-story-amend-", (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    try {
      const story = data.stories.create(CardId.make("wuxia"))
      const h = L.hold(data.store<StoryNode>(story))
      const body1 = "First note body long enough to verify blob storage and delta GC."
      const hash1 = hashUtf8(body1)
      const body2 = "Second note body replacing the first note during a later stage amend."
      const hash2 = hashUtf8(body2)
      const opFor = (hash: typeof hash1): NoteDeltaOp => ({
        op: "upsert",
        note: { key: "k1", summary: "s", bodyHash: hash, turnRefs: [NodeId.make(0)], updatedAtTurn: NodeId.make(0) },
      })

      // Stage 0: initial add (pending, no notes)
      const addCap = captureSql(() => h.commit(L.add(h.log, { parent: null, input: { text: "敲门" }, reply: [] })))
      assert.ok(!addCap.queries.some((q) => /note_ref/i.test(q)), "new node with no notes should skip note_ref")
      assert.ok(!addCap.execs.some((q) => /incremental_vacuum/i.test(q)))

      // Stage 1: narrate + record adds prose and note hash1
      const stage1 = captureSql(() =>
        h.commit(
          L.amend(h.log, NodeId.make(0), {
            reply: [{ type: "text", text: "门开了。" }],
            noteOps: [opFor(hash1)],
          }),
          { node: NodeId.make(0), calls: [], bodies: new Map([[hash1, body1]]) },
        ),
      )
      assert.ok(stage1.queries.some((q) => /insert into node_text/i.test(q)))
      assert.ok(!stage1.queries.some((q) => /from call c join call_ref/i.test(q)), "delta should skip releasedHashes")
      assert.ok(!stage1.execs.some((q) => /incremental_vacuum/i.test(q)))

      // Stage 2: amend non-text metadata only (prose & notes unchanged)
      const unchanged = captureSql(() => h.commit(L.amend(h.log, NodeId.make(0), { meta: "theater-done" })))
      assert.ok(!unchanged.queries.some((q) => /from call c join call_ref/i.test(q)), "0 releasedHashes")
      assert.ok(!unchanged.queries.some((q) => /node_text/i.test(q)), "0 FTS/node_text rewrites")
      assert.ok(!unchanged.queries.some((q) => /note_ref/i.test(q)), "0 note_ref writes")
      assert.ok(!unchanged.execs.some((q) => /incremental_vacuum/i.test(q)), "0 incremental_vacuum")

      // Stage 3: replace note hash1 with hash2 (prose still unchanged)
      const replaced = captureSql(() =>
        h.commit(L.amend(h.log, NodeId.make(0), { noteOps: [opFor(hash2)] }), {
          node: NodeId.make(0),
          calls: [],
          bodies: new Map([[hash2, body2]]),
        }),
      )
      assert.ok(
        !replaced.queries.some((q) => /from call c join call_ref/i.test(q)),
        "in-memory delta skips releasedHashes",
      )
      assert.ok(!replaced.queries.some((q) => /node_text/i.test(q)), "0 FTS/node_text rewrites when prose unchanged")
      assert.ok(!replaced.execs.some((q) => /incremental_vacuum/i.test(q)), "0 incremental_vacuum on turn amend")

      // Verify hash1 was collected and hash2 kept.
      const raw = new Database(file, { readonly: true })
      try {
        const kept = raw.query("select hash from blob where hash in (?, ?)").values(hash1, hash2).flat()
        assert.deepEqual(kept, [hash2])
      } finally {
        raw.close()
      }
    } finally {
      data.close()
    }
  }))

test("readBatch uses direct execution / deferred tx while write batch uses immediate tx and scoped GC", () =>
  withTempDir("tavern-read-write-batch-", (dir) => {
    const file = join(dir, "tavern.db")
    const db = new Database(file)
    try {
      db.exec("create table t (id integer primary key, v text); insert into t values (1, 'a'), (2, 'b')")
      let txCount = 0
      const modes: string[] = []
      const origTx = Object.getOwnPropertyDescriptor(Database.prototype, "transaction")!
      Object.defineProperty(Database.prototype, "transaction", {
        ...origTx,
        value: function (this: Database, fn: (...a: unknown[]) => unknown) {
          txCount++
          const wrapped = Reflect.apply(origTx.value as (...a: unknown[]) => Record<string, unknown>, this, [fn])
          return {
            deferred: (...a: unknown[]) => {
              modes.push("deferred")
              return (wrapped["deferred"] as (...x: unknown[]) => unknown)(...a)
            },
            immediate: (...a: unknown[]) => {
              modes.push("immediate")
              return (wrapped["immediate"] as (...x: unknown[]) => unknown)(...a)
            },
          }
        },
      })
      try {
        // Single-step readBatch: 0 transactions
        const single = readBatch(db, [rows("select id, v from t order by id")]) as [{ rows: [number, string][] }]
        assert.deepEqual(single[0].rows, [
          [1, "a"],
          [2, "b"],
        ])
        assert.equal(txCount, 0)

        // Multi-step readBatch: 1 deferred transaction
        const multi = readBatch(db, [rows("select count(*) from t"), rows("select v from t where id = 2")]) as [
          { rows: [number][] },
          { rows: [string][] },
        ]
        assert.equal(multi[0].rows[0][0], 2)
        assert.equal(multi[1].rows[0][0], "b")
        assert.deepEqual(modes, ["deferred"])

        // Write batch with DELETE ... RETURNING: immediate transaction
        const del = batch(db, [rows("delete from t where id = 1 returning id")]) as [{ rows: [number][] }]
        assert.deepEqual(del[0].rows, [[1]])
        assert.deepEqual(modes, ["deferred", "immediate"])
      } finally {
        Object.defineProperty(Database.prototype, "transaction", origTx)
      }
    } finally {
      db.close()
    }

    // Scoped blob GC on explicit story delete preserves shared blobs and probes temp._gc_cand with incremental_vacuum
    const file2 = join(dir, "gc.db")
    const data = open(file2)
    try {
      const shared = "Shared note across two stories, kept until both stories go."
      const sharedHash = hashUtf8(shared)
      const solo = "Solo note owned only by story A, released when story A is deleted."
      const soloHash = hashUtf8(solo)
      const mkOp = (hash: typeof sharedHash): NoteDeltaOp => ({
        op: "upsert",
        note: {
          key: hash.slice(0, 8),
          summary: "s",
          bodyHash: hash,
          turnRefs: [NodeId.make(0)],
          updatedAtTurn: NodeId.make(0),
        },
      })
      const a = data.stories.create(CardId.make("c"))
      const b = data.stories.create(CardId.make("c"))
      const ha = L.hold(data.store<StoryNode>(a))
      ha.commit(L.add(ha.log, { parent: null, noteOps: [mkOp(sharedHash), mkOp(soloHash)] }), {
        node: NodeId.make(0),
        calls: [],
        bodies: new Map([
          [sharedHash, shared],
          [soloHash, solo],
        ]),
      })
      const hb = L.hold(data.store<StoryNode>(b))
      hb.commit(L.add(hb.log, { parent: null, noteOps: [mkOp(sharedHash)] }), {
        node: NodeId.make(0),
        calls: [],
        bodies: new Map([[sharedHash, shared]]),
      })

      const delCap = captureSql(() => data.stories.del(a))
      assert.ok(
        delCap.queries.some((q) => /delete from blob where hash in \(select hash from temp\._gc_cand\)/i.test(q)),
        "expected scoped blob GC",
      )
      assert.ok(
        !delCap.queries.some((q) => /^delete from blob where not exists/i.test(q)),
        "must not scan entire blob table on story delete",
      )
      assert.ok(
        delCap.execs.some((q) => /pragma incremental_vacuum\(64\)/i.test(q)),
        "explicit delete keeps incremental_vacuum(64)",
      )

      const raw = new Database(file2, { readonly: true })
      try {
        assert.deepEqual(raw.query("select hash from blob where hash in (?, ?)").values(sharedHash, soloHash).flat(), [
          sharedHash,
        ])
      } finally {
        raw.close()
      }
    } finally {
      data.close()
    }
  }))

test("v39 -> v40 migrates cleanly, cardIndexSql avoids card.json, and CHAT_LIST uses materialized first_input", () =>
  withTempDir("tavern-v40-", (dir) => {
    const file = join(dir, "tavern.db")
    open(file).close()
    // Downgrade schema to exact v39 shape (no card.bytes, no card.world, no story.first_input, no call_story_seq).
    const raw = new Database(file)
    asV43(raw)
    const worldCardJson = JSON.stringify({
      title: "竹林世界",
      summary: "带世界状态",
      fiction: [],
      greetings: [],
      lore: [],
      guard: [],
      state: { schema: { type: "object" }, initial: {} },
      logic: "export function act(s) { return { state: s } }",
    })
    const plainCardJson = JSON.stringify({
      title: "素卡",
      fiction: [],
      greetings: [],
      lore: [],
      guard: [],
    })
    raw.exec(`
      pragma foreign_keys = off;
      begin;
      drop index if exists call_story_seq;
      create table card_v39 (id text primary key, title text not null, json text not null, updated integer not null, summary text, facets text, origin text);
      drop table card;
      alter table card_v39 rename to card;
      create table story_v39 (
        id integer primary key autoincrement,
        kind text not null default 'story' check (kind in ('story', 'chat')),
        card text,
        title text,
        head integer,
        next integer not null default 0,
        updated integer not null,
        starred integer not null default 0,
        persona text,
        yields integer not null default 0,
        pack text,
        turns integer not null default 0,
        last_input text,
        policy text,
        chat text,
        chat_grant text
      );
      drop table story;
      alter table story_v39 rename to story;
      insert into story (id, kind, card, title, head, next, updated, turns, last_input, chat)
        values (10, 'chat', null, '旧对话', 2, 3, 100, 2, '{"text":"第二句"}', '{}');
      insert into node (story, id, parent, json) values
        (10, 0, null, '{"id":0,"parent":null,"input":{"text":""},"status":"generated","steps":[]}'),
        (10, 1, 0, '{"id":1,"parent":0,"input":{"text":"第一句"},"status":"generated","steps":[]}'),
        (10, 2, 1, '{"id":2,"parent":1,"input":{"text":"第二句"},"status":"generated","steps":[]}');
      insert into node_text (story, node, text, note, prose, told, is_turn) values
        (10, 0, '', '', '', '', 0),
        (10, 1, '第一句', '', '', '', 1),
        (10, 2, '第二句', '', '', '', 1);
      pragma user_version = 39;
      commit;
      pragma foreign_keys = on;
    `)
    raw
      .query("insert into card (id, title, json, updated, summary, facets, origin) values (?, ?, ?, 1, ?, ?, ?)")
      .run(
        "world-card",
        "竹林世界",
        worldCardJson,
        "带世界状态",
        JSON.stringify({ exports: ["act"] }),
        JSON.stringify({ via: "file" }),
      )
    raw
      .query("insert into card (id, title, json, updated, summary, facets, origin) values (?, ?, ?, 1, null, '{}', ?)")
      .run("plain-card", "素卡", plainCardJson, JSON.stringify({ via: "workshop" }))
    raw.close()

    const data = open(file)
    try {
      const check = new Database(file, { readonly: true })
      try {
        assert.equal(check.query("pragma user_version").values()[0][0], latest)
        assert.deepEqual(check.query("pragma foreign_key_check").all(), [])
        assert.ok(
          check.query("select name from sqlite_master where type = 'index' and name = 'call_story_seq'").get(),
          "call_story_seq index must exist",
        )
      } finally {
        check.close()
      }

      // cards.index() reads bytes & world without touching card.json
      const indexCap = captureSql(() => data.cards.index())
      assert.ok(
        !indexCap.queries.some((q) => /cast\(json|json_type\(json/i.test(q)),
        `cardIndexSql must not read card.json: ${indexCap.queries.join("\n")}`,
      )
      const byId = Object.fromEntries(indexCap.result.map((c) => [c.id, c]))
      assert.deepEqual(byId["world-card"], {
        id: CardId.make("world-card"),
        title: "竹林世界",
        summary: "带世界状态",
        bytes: Buffer.byteLength(worldCardJson, "utf8"),
        world: ["state", "logic"],
        exports: ["act"],
      })
      assert.deepEqual(byId["plain-card"], {
        id: CardId.make("plain-card"),
        title: "素卡",
        bytes: Buffer.byteLength(plainCardJson, "utf8"),
        world: [],
      })

      // CHAT_LIST reads materialized first_input without correlated node_text subquery
      const chatCap = captureSql(() => data.chats.list())
      assert.ok(
        !chatCap.queries.some((q) => /join node_text/i.test(q)),
        `CHAT_LIST must not run correlated node_text subquery: ${chatCap.queries.join("\n")}`,
      )
      assert.equal(chatCap.result.length, 1)
      assert.deepEqual(chatCap.result[0].first, { text: "第一句" })
      assert.deepEqual(chatCap.result[0].last, { text: "第二句" })

      // Live drop of node 1 updates materialized first_input to node 2
      const h = L.hold(data.chatStore(StoryId.make(10)))
      h.commit(L.drop(h.log, NodeId.make(1)))
      assert.equal(data.chats.get(StoryId.make(10))?.first, null)

      // Creating a new chat sets first_input immediately
      const created = data.chats.create({}, { input: { text: "新开场" }, status: "pending", steps: [] })
      assert.deepEqual(created.chat.first, { text: "新开场" })
    } finally {
      data.close()
    }
  }))

test("configVersion invalidates on config/asset/story writes, skips pickRows when unchanged, and chats.get avoids double read", async () => {
  const data = open(":memory:")
  try {
    let pickCalls = 0
    let budgetReads = 0
    let namesReads = 0
    let chatGets = 0
    const tracked: typeof data = {
      ...data,
      pickRows: (ask) => {
        pickCalls++
        return data.pickRows(ask)
      },
      budget: {
        ...data.budget,
        read: () => {
          budgetReads++
          return data.budget.read()
        },
      },
      names: {
        ...data.names,
        read: () => {
          namesReads++
          return data.names.read()
        },
      },
      chats: {
        ...data.chats,
        get: (id) => {
          chatGets++
          return data.chats.get(id)
        },
      },
    }
    const M = fake((call) => defaultAnswer(readStage(call)))
    const lib = library({ data: tracked, model: () => M })
    lib.cards.install(chatCard, { via: "file" })
    const story = lib.stories.create(chatCard.id)

    // Repeated budget() and names() calls without writes hit the configVersion cache (1 SQL read each).
    lib.budget()
    lib.budget()
    lib.budget()
    assert.equal(budgetReads, 1)
    lib.names()
    lib.names()
    assert.equal(namesReads, 1)

    // Writing budget or names bumps configVersion and invalidates immediately.
    const v0 = data.configVersion()
    data.budget.write({ ceiling: 9000 })
    assert.ok(data.configVersion() > v0)
    assert.equal(lib.budget().ceiling, 9000)
    assert.equal(budgetReads, 2)

    const v1 = data.configVersion()
    data.names.write({ etag: '"v1"', at: Date.now() + 10_000, names: {} })
    assert.ok(data.configVersion() > v1)
    lib.names()
    assert.equal(namesReads, 2)

    // Two turns with no config writes: pickRows runs ONCE across both turns.
    pickCalls = 0
    await collect(lib.submit(story, { kind: "greet" }))
    await collect(lib.submit(story, { kind: "advance", input: { text: "一" } }))
    await collect(lib.submit(story, { kind: "advance", input: { text: "二" } }))
    assert.equal(pickCalls, 1, `expected 1 pickRows across unchanged turns, got ${pickCalls}`)

    // Pack, persona, local, and story-policy writes each bump configVersion and cause next turn to reload.
    const checkInvalidation = async (label: string, mutate: () => void) => {
      const beforeVer = data.configVersion()
      const beforePicks = pickCalls
      mutate()
      assert.ok(data.configVersion() > beforeVer, `${label} must bump configVersion`)
      await collect(lib.submit(story, { kind: "advance", input: { text: label } }))
      assert.equal(pickCalls, beforePicks + 1, `${label} must trigger exactly 1 pickRows reload`)
    }
    await checkInvalidation("pack put", () =>
      lib.packs.put({ id: PackId.make("p1"), name: "P1", entries: [{ id: "e1", text: "E1" }] }),
    )
    await checkInvalidation("persona put", () =>
      lib.personas.put({ id: PersonaId.make("u1"), name: "U1", text: "You are U1." }),
    )
    await checkInvalidation("local edit", () => lib.locals.write(chatCard.id, { tags: ["shelf"] }))
    await checkInvalidation("story choices patch", () => lib.stories.patch(story, { names: { hero: "林" } }))

    // Cold open of a chat via lib.chats.get(id) reads data.chats.get(id) ONCE (not twice).
    const { chat } = data.chats.create({}, { input: { text: "冷启动" }, status: "generated", steps: [] })
    chatGets = 0
    const view = lib.chats.get(chat.id)
    assert.equal(view.chat.id, chat.id)
    assert.equal(chatGets, 1, `expected 1 data.chats.get on cold open, got ${chatGets}`)
  } finally {
    data.close()
  }
})
