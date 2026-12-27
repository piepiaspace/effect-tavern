import { test } from "vite-plus/test"
// `tavern inspect` on what is old, partial or damaged: a library of an earlier version or one missing a table, a column
// or a row, and a backup without the fields of today's, are read by what they have, and say what they lack; a file with
// nothing to read is refused by code, never by a crash.
import assert from "node:assert/strict"
import { copyFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { open } from "../src/data.ts"
import { withTempDir } from "./helpers.ts"
import { asked, refusal, told, withFiles } from "./inspect-files.ts"
import { asV34, seedV34 } from "./v34.ts"

const everyCommand = [["summary"], ["tree"], ["turn", "1"], ["failed"], ["search", "剑"], ["blobs"]]

test("a library of an older version is read by the tables it has, and is not migrated", () =>
  withTempDir("tavern-inspect-", async (dir) => {
    const file = join(dir, "old.db")
    open(file).close()
    const db = new Database(file)
    asV34(db)
    seedV34(db, {
      id: 5,
      card: "wuxia",
      title: "旧故事",
      head: 1,
      nodes: [
        { id: 0, parent: null, input: { text: "" }, reply: [{ type: "text", text: "雨停了。" }] },
        { id: 1, parent: 0, input: { text: "拔剑" }, reply: [{ type: "text", text: "他拔剑。" }], end: "stopped" },
      ],
    })
    db.close()
    const { version, result } = await asked(dir, file)
    assert.equal(version, 34)
    assert.deepEqual(result.facts.absent, ["tool_ref", "attachment_ref"])
    const [story] = result.conversations
    assert.deepEqual([story.kind, story.id, story.title, story.nodes, story.stopped], ["story", 5, "旧故事", 2, 1])
    for (const args of everyCommand) await told(dir, file, ...args)
    assert.equal((await asked(dir, file, "turn", "1")).result.prose.text, "他拔剑。")
    const after = new Database(file, { readonly: true })
    assert.deepEqual(after.query("pragma user_version").get(), { user_version: 34 })
    after.close()
  }))

test("whatever table or column a library lacks, every command still answers", () =>
  withFiles(async (dir, { story }) => {
    const own = ["--story", String(story)]
    const altered = (name: string, sql: string) => {
      const file = join(dir, `${name}.db`)
      copyFileSync(join(dir, "library.db"), file)
      const db = new Database(file)
      db.exec(`pragma journal_mode = delete; pragma foreign_keys = off; ${sql}`)
      db.close()
      return file
    }
    for (const table of ["blob", "call", "call_ref", "note_ref", "tool_ref", "attachment_ref"]) {
      const file = altered(`no-${table}`, `drop table ${table}`)
      for (const args of everyCommand) await told(dir, file, ...args, ...own)
      assert.deepEqual((await asked(dir, file)).result.facts.absent, [table])
    }
    // a text gone with its table is said to be missing, and the node's own words of it stand
    const [letter] = (await asked(dir, "no-blob.db", "turn", "1", ...own)).result.attachments
    assert.deepEqual([letter.found, letter.text.text], [false, "旧信"])
    assert.equal((await asked(dir, "no-blob.db", ...own)).result.conversations[0].missingTexts, 2)

    const untitled = altered("no-title", "alter table story drop column title")
    assert.equal((await asked(dir, untitled, ...own)).result.conversations[0].title, null)
    // no node table: the conversations are listed, and there is no tree in them
    const bare = altered("no-node", "drop table node")
    assert.deepEqual(
      (await asked(dir, bare)).result.conversations.map((c: { nodes: number }) => c.nodes),
      [0, 0],
    )
    assert.deepEqual(await refusal(dir, bare, "turn", "1", ...own), { code: 1, error: "not-in-file" })
    // one damaged row costs that row alone
    const torn = altered("torn", `update node set json = '{"id":' where story = ${story} and id = 2`)
    const { total, notes } = (await asked(dir, torn, "tree", ...own)).result
    assert.deepEqual([total, notes], [3, ["1 nodes hold damaged JSON and are left out"]])
    assert.deepEqual(await refusal(dir, torn, "turn", "2", ...own), { code: 1, error: "file-unreadable" })
  }))

test("a file with nothing in it to read is refused by code", () =>
  withFiles(async (dir) => {
    writeFileSync(join(dir, "empty.json"), "")
    writeFileSync(join(dir, "half.json"), '{"snapshot":{"nodes":[')
    writeFileSync(join(dir, "text.db"), "not a database")
    writeFileSync(join(dir, "half.db"), readFileSync(join(dir, "library.db")).subarray(0, 5000))
    for (const file of ["empty.json", "half.json", "text.db", "half.db"])
      assert.deepEqual(await refusal(dir, file), { code: 1, error: "file-unreadable" })
  }))

test("an old, partial or damaged backup is read by the keys it has", () =>
  withTempDir("tavern-inspect-", async (dir) => {
    const write = (name: string, value: unknown) => {
      writeFileSync(join(dir, name), JSON.stringify(value))
      return name
    }
    const node = (id: number, parent: number | null, rest: object = {}) => ({
      id,
      parent,
      input: { text: `第${id}句` },
      reply: "旧式正文",
      ...rest,
    })
    // no version, a text on its line, prose a plain string, how it ended in `end`
    const last = node(1, 0, { end: "truncated", input: { text: "看", attachments: [{ text: "信" }] } })
    const old = write("old.json", {
      format: "effect-tavern/story",
      story: { id: 3 },
      snapshot: { nodes: [node(0, null), last], head: 1 },
    })
    for (const args of everyCommand) await told(dir, old, ...args)
    const turn = (await asked(dir, old, "turn", "1")).result
    assert.deepEqual([turn.status, turn.prose.text, turn.attachments[0].text.text], ["truncated", "旧式正文", "信"])

    // a parent that is gone, a loop, a head that is not there, an id twice, a lone low surrogate at the start
    const nodes = [node(0, 9, { reply: "\ude00渡口的灯" }), node(1, 2), node(2, 1), node(2, 0), { text: "no id" }]
    const tree = (await asked(dir, write("torn.json", { nodes, head: 77 }), "tree")).result
    assert.deepEqual(
      tree.nodes.map((n: { id: number }) => n.id),
      [0, 1, 2],
    )
    assert.equal(tree.notes.length, 3)
    assert.match((await asked(dir, "torn.json")).result.notes[0], /^2 nodes have no id of their own/)
    const [found] = (await asked(dir, "torn.json", "search", "渡口")).result.hits
    assert.ok(found.matches[0].snippet.includes("渡口的灯"))

    // a backup whose tree is gone, and JSON of some other kind: their keys, and no more
    const hollow = (await asked(dir, write("hollow.json", { format: "effect-tavern/chat", chat: { id: 4 } }))).result
    assert.deepEqual(
      hollow.facts.keys.map((k: { key: string }) => k.key),
      ["format", "chat"],
    )
    const other = await asked(dir, write("other.json", { name: "package", list: [1, 2] }))
    assert.equal(other.format, "json")
    assert.deepEqual(
      other.result.facts.keys.map((k: { key: string; type: string }) => [k.key, k.type]),
      [
        ["name", "string"],
        ["list", "array of 2"],
      ],
    )
    assert.deepEqual(await refusal(dir, "other.json", "tree"), { code: 1, error: "not-in-file" })
    for (const value of [null, 7, "x", []]) await told(dir, write("bare.json", value))
  }))
