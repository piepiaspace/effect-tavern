import { test } from "vite-plus/test"
import { CardId, NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The library (src/data.ts) in memory and on disk: a story's store is log.ts's Store, written change by change and read
// back as the same log, with head and next kept so a dropped id never returns; deleting a story takes its nodes with
// it; a fresh library seeds the starter writing pack once; hot open checks only `user_version`; a newer version is refused.
import * as L from "@effect-tavern/runtime/src/log.ts"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { library } from "../src/library.ts"
import type { Call, Filed } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { traced } from "../src/sqlite-calls.ts"
import { latest, upgrade } from "../src/sqlite-schema.ts"
import { asV43, asV34 } from "./v34.ts"

function call(phase: Call["phase"], out: unknown = null): Call {
  return { kind: "call", phase, out, msgs: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ms: 0 }
}
/** Calls filed under a node through the story's store with no node change: a node-less change, head where it is. */
const fileUnder = <T extends L.Noded>(h: ReturnType<typeof L.hold<T, Filed>>, node: number, calls: Call[]) =>
  h.commit([h.log, { head: h.log.head }], { node: NodeId.make(node), calls })

// Previous releases allowed whitespace in player-owned IDs. Opening their library must preserve all references.
test("Previous releases allowed whitespace in player-owned IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-stored-ids-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    const card = library({ data: seed }).cards.create("Card").id
    const story = seed.stories.create(card)
    seed.close()
    const sql = new Database(file)
    sql.query("insert into persona(id,name,json) values (?,?,?)").run(" persona ", "P", JSON.stringify("text"))
    sql.exec("insert into hat(id,name,json) values (' hat ','H','{}')")
    sql.exec("insert into pack(id,name,json) values (' pack ','K','{}')")
    sql
      .query(
        `update story set persona=' persona ', pack=' pack ',
           choices=json_set(choices,'$.persona',json('{"kind":"persona","id":" persona "}'))
         where id=?`,
      )
      .run(story)
    sql.close()
    const data = open(file)
    try {
      assert.equal(data.personas.list()[0].id, " persona ")
      assert.ok(data.hats.list().some((hat) => hat.id === " hat "))
      assert.equal(data.packs.get(" pack ")?.id, " pack ")
      const saved = data.stories.get(story)
      assert.deepEqual([saved?.persona, saved?.pack], [" persona ", " pack "])
      assert.deepEqual(library({ data }).session(story).timeline().nodes, [])
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface N extends L.Noded {
  text: string
  input?: { text: string; note?: string; invoke?: readonly string[] } // a turn's player input, what `turns` counts
  reply?: { type: string; text: string }[] // the model's parts; the text ones are the prose the search reads
}

test("Store: the authority commits, a fresh holder over the same rows equals it, and the next id is the stored one", async () => {
  const data = open(":memory:")
  // Store: the authority commits, a fresh holder over the same rows equals it, and the next id is the stored one.
  const story = data.stories.create(CardId.make("wuxia"))
  assert.deepEqual(
    { ...data.stories.get(story) },
    {
      id: story,
      card: "wuxia",
      persona: null,
      pack: null,
      choices: {
        pack: null,
        persona: { kind: "none" },
        names: {},
        palette: {},
        products: {},
      },
      title: null,
      cardTitle: "wuxia",
    },
  )
  assert.equal(data.stories.get(StoryId.make(999)), undefined)
  const store = data.store<N>(story)
  const h = L.hold(store)
  h.commit(L.add(h.log, { parent: null, text: "r" }))
  h.commit(L.add(h.log, { parent: NodeId.make(0), text: "c" }))
  h.commit(L.amend(h.log, NodeId.make(1), { text: "c'" }))
  h.commit(L.drop(h.log, NodeId.make(1)))
  const back = L.hold(data.store<N>(story))
  assert.deepEqual(L.snapshot(back.log), { nodes: [{ id: 0, parent: null, text: "r" }], head: 0, next: 2 })
  assert.equal(back.commit(L.add(back.log, { parent: NodeId.make(0), text: "d" })).node!.id, 2)
  assert.throws(() => data.store<N>(StoryId.make(99)).read(), /no story 99/)
  // unrecognized reply part types on stored nodes are dropped on read
  back.commit(
    L.amend(back.log, NodeId.make(0), {
      reply: [
        { type: "text", text: "p" },
        { type: "unknown", text: "a" },
      ],
    }),
  )
  assert.deepEqual(data.store<N>(story).read()!.nodes[0].reply, [{ type: "text", text: "p" }])
  back.commit(L.amend(back.log, NodeId.make(0), { reply: undefined }))
  // Calls: filed under a node in order, read back by node; gone with the node, and with the story.
  const trace = data.calls(story)
  fileUnder(back, 0, [call("narrate"), call("record")])
  fileUnder(back, 2, [call("lookup")])
  // an amend updates the node in place (never cascades to its calls), and appends the calls it carries
  back.commit(L.amend(back.log, NodeId.make(0), { text: "r'" }), { node: NodeId.make(0), calls: [call("record")] })
  assert.deepEqual(trace.list(), {
    0: [call("narrate"), call("record"), call("record")],
    2: [call("lookup")],
  })
  back.commit(L.drop(back.log, NodeId.make(2)))
  assert.deepEqual(Object.keys(trace.list()), ["0"])
  // Only a story's last `traced` nodes keep their calls, last by newest call: the oldest go on each add, and an amended
  // old node is recent again (its earlier calls already gone), taking the slot of the then-oldest.
  {
    const long = data.stories.create(CardId.make("trim"))
    const t = L.hold(data.store<N>(long))
    const calls = data.calls(long)
    const count = traced + 5
    for (let i = 0; i < count; i++)
      t.commit(L.add(t.log, { parent: i ? NodeId.make(i - 1) : null, text: String(i) }), {
        node: t.log.next,
        calls: [call("narrate", i), call("record", i)],
      })
    const ids = (from: number) => Array.from({ length: count - from }, (_, k) => String(from + k))
    assert.deepEqual(Object.keys(calls.list()), ids(5))
    assert.deepEqual(calls.list()[NodeId.make(5)], [call("narrate", 5), call("record", 5)])
    fileUnder(t, 0, [call("narrate", "again")])
    assert.deepEqual(Object.keys(calls.list()), ["0", ...ids(6)])
    assert.deepEqual(calls.list()[NodeId.make(0)], [call("narrate", "again")])
    fileUnder(back, 0, [call("narrate", "other story")]) // another story's trim leaves this one alone
    assert.equal(Object.keys(calls.list()).length, traced)
    data.stories.del(long)
  }
  // Stories list newest first per card, each with its turns: on the head's line, the nodes with a player line or a note
  // to the narrator; a root without input (a greeting) and a node whose input is blank are none, and a swipe (a sibling
  // with the parent's input) is the one turn it versions. Deleting one cascades to its nodes.
  back.commit(L.add(back.log, { parent: NodeId.make(0), text: "said", input: { text: "hello" } }))
  back.commit(L.add(back.log, { parent: NodeId.make(3), text: "noted", input: { text: "", note: "slower" } }))
  back.commit(L.add(back.log, { parent: NodeId.make(4), text: "blank", input: { text: "" } }))
  assert.equal(data.stories.list("wuxia")[0].turns, 2) // the root "r" has no input, "blank" an empty one
  back.commit(L.add(back.log, { parent: NodeId.make(0), text: "said again", input: { text: "hello" } })) // a swipe of node 3: head 6
  assert.equal(data.stories.list("wuxia")[0].turns, 1) // the line is 6 → 0: one turn, the other line's not counted
  back.commit(L.checkout(back.log, NodeId.make(3))) // back on the first line, at its newest leaf
  assert.equal(data.stories.list("wuxia")[0].turns, 2)
  const second = data.stories.create(CardId.make("wuxia")) // made after the commits above: newest, so first
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.id, s.turns]),
    [
      [second, 0],
      [story, 2],
    ],
  )
  assert.equal(data.stories.list("other").length, 0)
  // The row's `last` is the input of the line's last turn (the note-only one here), null on the fresh story; a star is
  // a flag on the row, off by default and leaving `updated` alone.
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.starred, s.last]),
    [
      [false, null],
      [false, { text: "", note: "slower" }],
    ],
  )
  data.stories.star(story, true)
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.id, s.starred]),
    [
      [second, false],
      [story, true],
    ],
  )
  // Let the next commit have a later millisecond than the second story’s creation.
  const created = Date.now()
  while (Date.now() <= created) await Bun.sleep(1)
  // The search: the head's line only (node 6, the swipe off the line, never hits), the earliest hit node first with the
  // field that hit (the line, then the note, then the prose) cut to a window, numbered by the turns up to it (the
  // greeting is turn 0), and the count of hit nodes; ASCII case folds; blank hits nothing.
  back.commit(L.amend(back.log, NodeId.make(0), { reply: [{ type: "text", text: "An opening scene." }] }))
  back.commit(
    L.add(back.log, {
      parent: NodeId.make(5),
      text: "rain",
      input: { text: "look up" },
      reply: [
        { type: "reasoning", text: "hidden hello" },
        { type: "text", text: "A rainy night " },
        { type: "text", text: "on Bamboo Ridge." },
      ],
    }),
  )
  const hits = (q: string) => data.stories.search("wuxia", q)
  assert.deepEqual(hits("hello"), [{ id: story, turn: 1, kind: "input", text: "hello", count: 1 }])
  assert.deepEqual(hits("SLOWER"), [{ id: story, turn: 2, kind: "note", text: "slower", count: 1 }])
  assert.deepEqual(hits("Ärger"), []) // only ASCII folds, on both sides: Ä stays Ä (SQLite's lower()), so the query must match as typed
  back.commit(L.add(back.log, { parent: NodeId.make(7), text: "umlaut", input: { text: "Ärger im İstanbul" } }))
  assert.deepEqual(hits("Ärger"), [{ id: story, turn: 4, kind: "input", text: "Ärger im İstanbul", count: 1 }])
  assert.deepEqual(hits("ärger"), [])
  assert.equal(hits("stan")[0].text, "Ärger im İstanbul") // the fold keeps the length: the window is cut where it was found
  back.commit(L.drop(back.log, NodeId.make(8)))
  assert.deepEqual(hits("bamboo"), [
    { id: story, turn: 3, kind: "reply", text: "A rainy night on Bamboo Ridge.", count: 1 },
  ])
  assert.deepEqual(hits("opening"), [{ id: story, turn: 0, kind: "reply", text: "An opening scene.", count: 1 }])
  assert.deepEqual(hits("n"), [{ id: story, turn: 0, kind: "reply", text: "An opening scene.", count: 2 }]) // the root and node 7
  assert.deepEqual([hits("hidden"), hits(""), hits("  ")], [[], [], []]) // a reasoning part is not prose
  assert.deepEqual(data.stories.search("other", "hello"), [])
  {
    const long = `${"x".repeat(50)}needle${"y".repeat(200)}`
    back.commit(L.add(back.log, { parent: NodeId.make(7), text: "long", input: { text: long } }))
    assert.equal(hits("needle")[0].text, `…${"x".repeat(30)}needle${"y".repeat(90)}…`)
    back.commit(L.drop(back.log, NodeId.make(9)))
  }
  // A batch delete takes the card's own among the ids given in one go, answering them; another card's and a stranger's
  // are skipped. The listing narrows to one story by id, none for another card's. Without a card the listing and the
  // search are every card's, each row naming its card, and one story is found by id alone.
  {
    const [x, y, z] = [
      data.stories.create(CardId.make("wuxia")),
      data.stories.create(CardId.make("wuxia")),
      data.stories.create(CardId.make("other")),
    ]
    assert.deepEqual(
      data.stories.list("wuxia", y).map((s) => s.id),
      [y],
    )
    assert.deepEqual([data.stories.list("wuxia", z), data.stories.list("wuxia", StoryId.make(9999))], [[], []])
    assert.deepEqual(
      data.stories.list(undefined, z).map((s) => [s.id, s.card]),
      [[z, "other"]],
    )
    assert.deepEqual(
      data.stories.list().map((s) => s.card),
      ["other", "wuxia", "wuxia", "wuxia", "wuxia"],
    )
    assert.deepEqual(data.stories.search(undefined, "hello"), data.stories.search("wuxia", "hello")) // "other" has none
    // the one row, its line walked alone, equal to its row in the whole listing
    assert.deepEqual(
      data.stories.list("wuxia", story)[0],
      data.stories.list("wuxia").find((s) => s.id === story),
    )
    assert.deepEqual(data.stories.delMany("wuxia", [x, y, z, StoryId.make(9999)]), [x, y])
    assert.equal(data.stories.list("other").length, 1)
    data.stories.del(z)
    assert.deepEqual(
      data.stories.list("wuxia").map((s) => s.id),
      [story, second], // the commits above made `story` the newer
    )
  }
  // A chip-only input is a player turn in both shelf counts and search result numbering.
  {
    const id = data.stories.create(CardId.make("chips"))
    const h = L.hold(data.store<N>(id))
    const g = h.commit(L.add(h.log, { parent: null, text: "greeting", input: { text: "" } })).node!
    const n = h.commit(
      L.add(h.log, {
        parent: g.id,
        text: "chip",
        input: { text: "", invoke: ["pack:p/guide"] },
        reply: [{ type: "text", text: "CHIP ONLY RESPONSE" }],
      }),
    ).node!
    assert.equal(data.stories.list("chips", id)[0].turns, 1)
    assert.equal(data.stories.search("chips", "CHIP ONLY RESPONSE")[0].turn, 1)
    assert.deepEqual(data.stories.list("chips", id)[0].last, n.input)
    data.stories.del(id)
  }
  data.stories.del(story)
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => s.id),
    [second],
  )
  assert.throws(() => data.store<N>(story).read(), /no story/)
  assert.deepEqual(trace.list(), {})
  data.close()
})

test("Hot open reads only user_version and refuses newer libraries", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-hot-open-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const check = new Database(file)
    assert.equal(check.query("pragma user_version").values()[0][0], latest)
    assert.equal(check.query("pragma foreign_key_check").all().length, 0)
    check.close()
    // The hot open reads only the stamp. No table probes or DDL recur.
    const queries: string[] = []
    // eslint-disable-next-line typescript/unbound-method
    const prepare = Database.prototype.query
    // eslint-disable-next-line typescript/unbound-method
    const exec = Database.prototype.exec
    Database.prototype.query = new Proxy(prepare, {
      apply(target, db, [sql]: [string]) {
        queries.push(sql)
        return Reflect.apply(target, db, [sql])
      },
    })
    Database.prototype.exec = function (sql) {
      queries.push(sql)
      return exec.call(this, sql)
    }
    try {
      open(file).close()
    } finally {
      Database.prototype.query = prepare
      Database.prototype.exec = exec
    }
    assert.ok(queries.some((sql) => /pragma user_version/i.test(sql)))
    assert.ok(
      !queries.some((sql) => /json_extract|sqlite_master|pragma_table_info|create table|alter table/i.test(sql)),
      queries.join("\n"),
    )
    const newer = new Database(file)
    newer.exec("pragma user_version = 999")
    newer.close()
    assert.throws(() => open(file), /newer than supported/)
    const older = new Database(file)
    older.exec("pragma user_version = 24")
    older.close()
    assert.throws(() => open(file), /older than minimum supported/)
    // A v1.0.0 database (user_version = 1 on the v34 schema with story.policy) self-heals to v34 and walks to latest.
    const v100 = new Database(file)
    asV34(v100)
    v100.exec("pragma user_version = 1")
    v100.close()
    const healed = open(file)
    healed.close()
    const stamped = new Database(file)
    assert.equal(stamped.query("pragma user_version").values()[0][0], latest)
    stamped.close()
    // A genuine ancient v1 database (no story.policy) is still refused as LibraryOlder.
    const ancientFile = join(dir, "ancient-v1.db")
    const ancient = new Database(ancientFile)
    ancient.exec("create table story (id integer primary key, card text not null); pragma user_version = 1;")
    ancient.close()
    assert.throws(() => open(ancientFile), /older than minimum supported/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an early v35 library gains receipts, drafts and outside permissions without rebuilding conversations", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v35-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    const card = library({ data: seed }).cards.create("Kept").id
    const story = seed.stories.create(card)
    seed.close()
    const db = new Database(file)
    asV43(db)
    db.exec("drop table mutation_receipt; drop table card_draft; drop table outside; pragma user_version=35")
    db.close()
    open(file).close()
    const check = new Database(file)
    try {
      for (const table of ["mutation_receipt", "card_draft", "outside"])
        assert.deepEqual(check.query("select * from " + table).all(), [])
      assert.deepEqual(check.query("select card from story where id=?").get(story), { card })
      assert.deepEqual(check.query("pragma foreign_key_check").all(), [])
    } finally {
      check.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("v0.35.0 (user_version 32) library upgrades cleanly to latest", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v32-upgrade-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const raw = new Database(file)
    asV34(raw)
    // Simulate a v0.35.0 (user_version 32) database: story.dreaming instead of policy, routing.foldThreshold, legacy node shape + handoff.
    raw.exec(`
      alter table story drop column policy;
      alter table story add column dreaming integer;
      insert into story (id, card, updated, dreaming) values (1, 'c1', 1, 0);
      insert into node (story, id, parent, json) values (1, 0, null, '${JSON.stringify({
        id: 0,
        parent: null,
        input: { text: "hello" },
        reply: [{ type: "text", text: "scene" }],
        patches: [{ op: "add", path: "/x", value: 1 }],
        end: "end",
        handoff: { text: "old" },
      })}');
      insert into routing (id, json) values (1, '{"foldThreshold":0.5}');
      pragma user_version = 32;
    `)
    raw.close()

    const upgraded = open(file)
    try {
      assert.deepEqual(upgraded.stories.get(StoryId.make(1))?.choices.persona, { kind: "none" })
      const node = upgraded.store<L.Noded & Record<string, unknown>>(StoryId.make(1)).read()!.nodes[0]
      assert.equal(node["proseStatus"], "generated")
      assert.equal(node["handoff"], undefined)
      assert.deepEqual(node["record"], { patches: [{ op: "add", path: "/x", value: 1 }], events: [] })
    } finally {
      upgraded.close()
    }
    const verify = new Database(file)
    assert.equal(verify.query("pragma user_version").values()[0][0], latest)
    verify.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The default pack (#239): a fresh library is seeded with the first-party pack once, at creation, marked the default;
// one whose player deleted every pack stays empty.
test("The default pack (#239)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-default-pack-"))
  try {
    const s = createStarterPack()
    const fresh = join(dir, "fresh.db")
    const made = open(fresh)
    assert.deepEqual([made.packs.list(), made.packs.default()], [[s], "starter"])
    made.packs.del("starter")
    assert.equal(made.packs.default(), null)
    made.close()
    const reopened = open(fresh)
    assert.deepEqual([reopened.packs.list(), reopened.packs.default()], [[], null])
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The lock: one process per library file. A lock naming a live process (here our parent) is not ours: opening fails or
// isolates into a fresh library only with explicit isolateOnBusy; a dead owner is taken over, and on exit the lock goes.
test("The lock: one process per library file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-lock-"))
  const file = join(dir, "tavern.db")
  writeFileSync(`${file}.lock`, String(process.ppid))
  assert.throws(
    () => open(file),
    (e: Error) => e.message.includes(file) && e.message.includes(String(process.ppid)),
  )
  // Without an application handler, SIGTERM cleans every library and retains signal termination.
  const childFiles = [join(dir, "one.db"), join(dir, "two.db")]
  const stopped = spawnSync(process.execPath, [
    "-e",
    `import { open } from ${JSON.stringify(new URL("../src/data.ts", import.meta.url).href)}
     for (const file of process.argv.slice(1)) open(file)
     process.kill(process.pid, "SIGTERM")
     await Bun.sleep(1000)`,
    ...childFiles,
  ])
  assert.equal(stopped.signal, "SIGTERM", stopped.stderr.toString())
  for (const childFile of childFiles) assert.ok(!existsSync(`${childFile}.lock`))
  const other = open(file, { isolateOnBusy: true })
  assert.equal(other.file, join(dir, String(process.pid), "tavern.db"))
  assert.equal(readFileSync(`${other.file}.lock`, "utf8"), String(process.pid))
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.ppid)) // the owner's lock untouched
  other.close()
  writeFileSync(`${file}.lock`, String(spawnSync("true").pid)) // exited: a stale lock
  const taken = open(file)
  assert.equal(taken.file, file)
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.pid))
  // Ctrl-C can be handled by interactive play while this library stays open.
  const interrupted = Promise.withResolvers<void>()
  process.once("SIGINT", () => interrupted.resolve())
  process.kill(process.pid, "SIGINT")
  await interrupted.promise
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.pid))
  assert.equal(open(file).file, file) // our own lock (Vite re-evaluating the module): the same library
  taken.close()
  process.on("exit", () => {
    assert.ok(!existsSync(`${file}.lock`))
    rmSync(dir, { recursive: true })
  })
})

test("v38 upgrades frozen execution modes and sparse story policies without changing offstage", () => {
  const db = new Database(":memory:")
  try {
    upgrade(db, 0)
    asV43(db)
    db.exec(`pragma user_version = 37;
      insert into story (id, card, updated, policy) values
        (1, 'card', 0, '{"lookup":true,"dream":false,"offstage":true}'), (2, 'card', 0, null);
      insert into node (story, id, json) values
        (1,0,'{"frozenPlan":{"lookup":true,"narrate":true,"polish":false,"record":false,"theater":true,"dream":false,"offstage":false},"reply":[]}'),
        (2,0,'{"reply":[]}');`)
    upgrade(db, 37)
    assert.equal(db.query("pragma user_version").values()[0][0], latest)
    assert.deepEqual(
      db
        .query("select choices from story order by id")
        .values()
        .flat()
        .map((v) => v && JSON.parse(String(v)).persona),
      [{ kind: "none" }, { kind: "none" }],
    )
    assert.deepEqual(
      db
        .query("select json from node order by story")
        .values()
        .flat()
        .map((v) => JSON.parse(String(v))),
      [
        {
          frozenPlan: {
            lookup: "direct",
            narrate: "direct",
            polish: "off",
            record: "off",
            theater: "direct",
            dream: "off",
            offstage: false,
          },
          reply: [],
        },
        { reply: [] },
      ],
    )
  } finally {
    db.close()
  }
})

test("v42 removes language model targets and v53 migrates dedicated decision settings to providers", () => {
  const config = { enabled: false, driver: "google", model: "m", secret: "s", proxy: false, headers: { mode: "keep" } }
  for (const legacy of [
    { mode: "llm", enabled: true, target: { provider: "p", model: "m" } },
    { mode: "native", ...config },
  ]) {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      asV43(db)
      db.exec("pragma user_version = 41")
      db.query("insert into decision values (1, ?)").run(JSON.stringify(legacy))
      upgrade(db, 41)
      const providers = db
        .query("select id, name, json from decision_provider")
        .values()
        .map(([id, name, v]) => ({ id, name, ...JSON.parse(String(v)) }))
      const active = db.query("select provider, model from decision_active").values()
      assert.deepEqual(
        providers,
        legacy.mode === "llm"
          ? []
          : [
              {
                id: "decision-default",
                name: "Google Gemini Decisions",
                enabled: false,
                format: "google",
                models: ["m"],
                secret: "s",
                proxy: false,
                headers: { mode: "keep" },
              },
            ],
      )
      assert.deepEqual(active, legacy.mode === "llm" ? [] : [["decision-default", "m"]])
    } finally {
      db.close()
    }
  }
})

test("v52 -> v53 migrates legacy singleton decision drivers including typesafe -> systemone", () => {
  const cases = [
    {
      legacy: { enabled: true, driver: "typesafe", model: "jev-latest", url: "https://s1.test/v1", secret: "k1" },
      name: "System One (Clef / Jev)",
      format: "systemone",
      models: ["jev-latest"],
      active: [["decision-default", "jev-latest"]],
    },
    {
      legacy: { enabled: false, driver: "openai", model: "gpt-6-luna", proxy: false },
      name: "OpenAI Decisions",
      format: "openai",
      models: ["gpt-6-luna"],
      active: [["decision-default", "gpt-6-luna"]],
    },
    {
      legacy: { enabled: true, driver: "google", model: "   " },
      name: "Google Gemini Decisions",
      format: "google",
      models: [],
      active: [],
    },
  ]
  for (const tc of cases) {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      db.exec(`drop table decision_provider; drop table decision_active;
        create table decision (id integer primary key check (id = 1), json text not null);
        pragma user_version = 52;`)
      db.query("insert into decision values (1, ?)").run(JSON.stringify(tc.legacy))
      upgrade(db, 52)
      const [row] = db.query("select id, name, json from decision_provider").values()
      assert.equal(row[0], "decision-default")
      assert.equal(row[1], tc.name)
      const parsed = JSON.parse(String(row[2]))
      assert.equal(parsed.format, tc.format)
      assert.equal(parsed.driver, undefined)
      assert.equal(parsed.model, undefined)
      assert.deepEqual(parsed.models, tc.models)
      assert.equal(parsed.enabled, tc.legacy.enabled)
      assert.deepEqual(db.query("select provider, model from decision_active").values(), tc.active)
      assert.deepEqual(db.query("select name from sqlite_master where type='table' and name='decision'").values(), [])
    } finally {
      db.close()
    }
  }
})

test("v41 gives the reply back to the narrator and keeps polish's take beside it", () => {
  const db = new Database(":memory:")
  try {
    upgrade(db, 0)
    asV43(db)
    db.exec("pragma user_version = 40; insert into story (id, card, updated) values (1, 'card', 0)")
    const thought = { type: "reasoning", text: "想", providerOptions: { p: { signature: "s" } } }
    const plain = { reply: [thought, { type: "text", text: "没润色过" }] }
    const nodes = [
      { reply: [thought, { type: "text", text: '改过的"一句"' }], rawProse: "原来的\n一句", theaters: {} },
      plain,
    ]
    for (const [id, node] of nodes.entries())
      db.query("insert into node (story, id, json) values (1, ?, ?)").run(id, JSON.stringify(node))
    upgrade(db, 40)
    assert.deepEqual(
      db
        .query("select json from node order by id")
        .values()
        .map(([v]) => JSON.parse(String(v))),
      [
        {
          reply: [thought, { type: "text", text: "原来的\n一句" }],
          theaters: {},
          polished: { text: '改过的"一句"', shown: true },
        },
        plain,
      ],
    )
  } finally {
    db.close()
  }
})

test("v39 restores the frozen plan stored as text by v38", () => {
  const db = new Database(":memory:")
  try {
    upgrade(db, 0)
    asV43(db)
    db.exec("pragma user_version = 38; insert into story (id, card, updated) values (1, 'card', 0)")
    const modes = { lookup: "direct", narrate: "direct", polish: "off", record: "off", theater: "off" }
    const plans = [
      { ...modes, dream: "off", offstage: false },
      { ...modes, dream: "direct", offstage: true },
      { ...modes, dream: "off", offstage: true },
    ]
    for (const [id, { offstage, ...plan }] of plans.entries()) {
      const frozenPlan = id === 2 ? { ...plan, offstage } : JSON.stringify(plan)
      db.query("insert into node (story, id, json) values (1, ?, ?)").run(id, JSON.stringify({ frozenPlan, reply: [] }))
    }
    upgrade(db, 38)
    assert.deepEqual(
      db
        .query("select json from node order by id")
        .values()
        .map(([v]) => JSON.parse(String(v))),
      plans.map((frozenPlan) => ({ frozenPlan, reply: [] })),
    )
  } finally {
    db.close()
  }
})
