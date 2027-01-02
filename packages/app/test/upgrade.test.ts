import { test } from "vite-plus/test"
// The step to v35 (#352) as the app runs it: every statement a synchronous request over the page's /__db bridge
// (web/sqlite.ts, db.go), here on bun:sqlite. The step crosses a fixed number of times whatever the library holds, and
// never opens a batch inside the transaction it runs in.
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { Database as PageDatabase } from "../web/sqlite.ts"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { open } from "../../server/src/data.ts"
import { library } from "../../server/src/library.ts"
import { latest, upgrade } from "../../server/src/sqlite-schema.ts"
import { withTempDir } from "../../server/test/helpers.ts"
import { asV34, seedV34 } from "../../server/test/v34.ts"
import { CARDS_MOVED, checkV48, looping, seedV53, V52_MOVED, V53_MOVED, V54_MOVED, V55_MOVED } from "./upgrade-v48.ts"

type Call = { mode: string; sql: string; params?: never[] }
const reply = (db: Database, c: Call) => {
  if (c.mode === "exec") {
    db.exec(c.sql)
    return JSON.stringify({ changes: 0, lastInsertRowid: 0 })
  }
  const q = db.query(c.sql)
  if (c.mode === "rows") {
    const rows = q.values(...(c.params ?? []))
    return JSON.stringify({ columns: q.columnNames, rows })
  }
  const r = q.run(...(c.params ?? []))
  return JSON.stringify({ changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid) })
}

test("v48, v51, v52 and v54 cross a fixed number of times with populated cards and preserve JSON types and hashes", () => {
  const db = new Database(":memory:")
  try {
    checkV48((body) => reply(db, JSON.parse(body)))
  } finally {
    db.close()
  }
})

test("a v53 library opens at v54: its cards decode and stand clean on their anchors, and a steered line is found", () =>
  withTempDir("tavern-app-v54-", (dir) => {
    const file = join(dir, "library.db")
    open(file).close()
    const db = new Database(file)
    db.exec("pragma foreign_keys = on")
    seedV53(db, 2, 1)
    db.exec("pragma user_version = 53")
    db.close()
    const data = open(file)
    try {
      const lib = library({ data })
      for (const id of ["loop-0", "loop-1"].map((s) => CardId.make(s))) {
        assert.equal(lib.checkpoints.get("card", id).standing.status, "clean")
        const card = decodeCard({ id, ...(data.cards.get(id) as object) })
        assert.deepEqual(
          card.passages?.map((p) => p.boundary),
          ["chapter", undefined, undefined],
        )
      }
      // what v53 let a card say is refused whole now, never read as one of the two
      assert.throws(() => decodeCard({ id: "loop-0", ...looping("轮回", true) }), /boundary/)
      for (const words of ["先别动灯塔守则", "潮汐"])
        assert.deepEqual(
          data.chats.search(words).map(({ id, kind, count }) => ({ id, kind, count })),
          [{ id: 2, kind: "input", count: 1 }],
        )
      assert.deepEqual(data.chats.search("暗自盘算"), [])
    } finally {
      data.close()
    }
  }))

/** A v34 library with `chats` stories on the built-in free-chat card, three nodes each, and one on a player's card. */
const v34 = (file: string, chats: number) => {
  open(file).close()
  const db = new Database(file)
  asV34(db)
  db.exec(`insert into card (id, title, json, updated, origin) values
    ('_free-chat', '自由对话', '{}', 1, '{"via":"builtin"}'), ('wuxia', '竹林', '{}', 1, '{"via":"file"}')`)
  const node = (id: number, parent: number | null) => ({
    id,
    parent,
    input: { text: `第 ${id} 句` },
    reply: [{ type: "text", text: "嗯。" }],
    proseStatus: "generated",
  })
  for (let id = 1; id <= chats + 1; id++)
    seedV34(db, {
      id,
      card: id > chats ? "wuxia" : "_free-chat",
      head: 2,
      nodes: [node(0, null), node(1, 0), node(2, 1)],
    })
  db.close()
}

test("the step to v35 crosses the bridge a fixed number of times, none of them a batch", () =>
  withTempDir("tavern-app-v35-", (dir) => {
    const counts = [3, 60].map((chats) => {
      const file = join(dir, `${chats}.db`)
      v34(file, chats)
      const db = new Database(file)
      db.exec("pragma foreign_keys = on")
      const modes: string[] = []
      let throughV35 = 0,
        throughV36 = 0,
        throughV37 = 0,
        throughV38 = 0,
        throughV39 = 0,
        throughV40 = 0,
        throughV41 = 0,
        throughV42 = 0,
        throughV43 = 0,
        throughV44 = 0,
        throughV45 = 0,
        throughV47 = 0
      const page = globalThis as { XMLHttpRequest?: unknown }
      const saved = page.XMLHttpRequest
      page.XMLHttpRequest = class {
        status = 0
        responseText = ""
        open() {}
        setRequestHeader() {}
        send(body: string) {
          const c = JSON.parse(body) as Call
          modes.push(c.mode)
          if (c.sql === "pragma foreign_keys = on" && throughV35 === 0) throughV35 = modes.length
          if (c.sql === "pragma user_version = 37; commit") throughV37 = modes.length
          if (c.sql === "pragma user_version = 38; commit") throughV38 = modes.length
          if (c.sql === "pragma user_version = 39; commit") throughV39 = modes.length
          if (c.sql === "pragma user_version = 40; commit") throughV40 = modes.length
          if (c.sql === "pragma user_version = 41; commit") throughV41 = modes.length
          if (c.sql === "pragma user_version = 43; commit") throughV43 = modes.length
          if (c.sql === "pragma user_version = 44; commit") throughV44 = modes.length
          if (c.sql === "pragma user_version = 45; commit") throughV45 = modes.length
          if (c.sql === "pragma user_version = 47; commit") throughV47 = modes.length
          if (c.sql === "pragma user_version = 42; commit") throughV42 = modes.length
          if (c.sql === "pragma user_version = 36; commit") throughV36 = modes.length
          try {
            this.responseText = reply(db, c)
            this.status = 200
          } catch (e) {
            this.status = 422
            this.responseText = JSON.stringify({ error: String(e) })
          }
        }
      }
      try {
        const bridged = new PageDatabase(file)
        modes.length = 0
        upgrade(bridged as unknown as Database, 34)
      } finally {
        page.XMLHttpRequest = saved
      }
      assert.equal(db.query("pragma user_version").values()[0][0], latest)
      assert.deepEqual(db.query("select kind, count(*) from story group by kind order by kind").values(), [
        ["chat", chats],
        ["story", 1],
      ])
      db.close()
      assert.ok(!modes.includes("batch") && !modes.includes("read-batch"), modes.join(","))
      // Restoring foreign keys ends the v35 rebuild. The v36..v39 steps need 3 calls each; v40 checks columns once + 3; v41 and v42 need 3 each; v43 reads the cards once + 3; v44 reads the stored values once + 6; v45 needs 3; v46 migrates attachment lines; v47 creates the Agent checkpoint table.
      assert.ok(throughV35 > 0)
      assert.equal(throughV36 - throughV35, 3)
      assert.equal(throughV37 - throughV36, 3)
      assert.equal(throughV38 - throughV37, 3)
      assert.equal(throughV39 - throughV38, 3)
      assert.equal(throughV40 - throughV39, 4)
      assert.equal(throughV41 - throughV40, 3)
      assert.equal(throughV42 - throughV41, 3)
      assert.equal(throughV43 - throughV42, 4)
      assert.equal(throughV44 - throughV43, 7)
      assert.equal(throughV45 - throughV44, 3)
      assert.equal(throughV47 - throughV45, 12)
      const tailLen = CARDS_MOVED.length + V52_MOVED.length + V53_MOVED.length + V54_MOVED.length + V55_MOVED.length
      const [v48, v50, moves] = [
        modes.slice(throughV47, -(tailLen + 4)),
        modes.slice(-(tailLen + 4), -tailLen),
        modes.slice(-tailLen),
      ]
      assert.deepEqual(v48, ["exec", "exec", "rows", "run", "exec", "exec", "exec", "exec", "exec"])
      assert.deepEqual(v50, ["exec", "exec", "rows", "exec"])
      assert.deepEqual(moves, [...CARDS_MOVED, ...V52_MOVED, ...V53_MOVED, ...V54_MOVED, ...V55_MOVED])
      return throughV35
    })
    assert.equal(counts[0], counts[1])
    assert.ok(counts[0] <= 12, `crossed ${counts[0]} times`)
  }))
