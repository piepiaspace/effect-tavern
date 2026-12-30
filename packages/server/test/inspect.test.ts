import { test } from "vite-plus/test"
// `tavern inspect` (src/inspect/) on files made by what writes them (inspect-files.ts): each of the four kinds told by
// its content, texts read back by hash, a library left byte for byte as it was, one JSON value under --json, and an exit
// code for each way it can end. Run through the tavern's own command line; the thin entry (bin/tavern-inspect.ts) is
// held to the same answers. Old, partial and damaged files: inspect-damaged.test.ts.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { open } from "../src/data.ts"
import { latest } from "../src/sqlite-schema.ts"
import { asV47 } from "./v34.ts"
import { withTempDir } from "./helpers.ts"
import { asked, hashes, letter, longPrompt, noteBody, refusal, told, toolOutput, withFiles } from "./inspect-files.ts"

test("inspect reads v47 without migrating and reports the same conversations after v48", () =>
  withFiles(async (dir) => {
    const file = join(dir, "library.db")
    const db = new Database(file)
    try {
      asV47(db)
      db.exec(`insert into routing values(1,'{"budget":{"ceiling":8000}}');
        update story set policy='{"record":"agent","externalMcp":[{"serverId":"old"}]}' where kind='story'`)
    } finally {
      db.close()
    }
    const bytes = readFileSync(file)
    const before = await asked(dir, "library.db")
    assert.equal(before.version, 47)
    assert.deepEqual(readFileSync(file), bytes)
    const current = open(file)
    try {
      assert.deepEqual(current.budget.read(), { ceiling: 8000 })
      assert.deepEqual(current.agents.list(), {})
    } finally {
      current.close()
    }
    const after = await asked(dir, "library.db")
    assert.equal(after.version, latest)
    assert.deepEqual(after.result.conversations, before.result.conversations)
  }))

test("each file is told by its content, not its name", () =>
  withFiles(async (dir) => {
    const format = async (file: string) => {
      const { format, version, command } = await asked(dir, file)
      assert.equal(command, "summary")
      return [format, version]
    }
    const library = await format("library.db")
    assert.equal(library[0], "library")
    assert.ok(library[1] >= 46)
    assert.deepEqual(await format("story.json"), ["story", 8])
    assert.deepEqual(await format("chat.json"), ["chat", 2])
    assert.deepEqual(await format("turns.jsonl"), ["turns", null])
    // a name that says nothing, or something else
    copyFileSync(join(dir, "library.db"), join(dir, "sent.bin"))
    copyFileSync(join(dir, "chat.json"), join(dir, "sent.txt"))
    assert.deepEqual(await format("sent.bin"), library)
    assert.deepEqual(await format("sent.txt"), ["chat", 2])
    // a log of one line is a JSON value too, and still a log
    writeFileSync(join(dir, "one.json"), readFileSync(join(dir, "turns.jsonl"), "utf8").split("\n")[0])
    assert.deepEqual(await format("one.json"), ["turns", null])
  }))

test("summary counts a tree's branches and failures, alike in a library and its backup", () =>
  withFiles(async (dir, { chat }) => {
    const { version, result: whole } = await asked(dir, "library.db")
    assert.equal(whole.facts.userVersion, version)
    assert.deepEqual(whole.facts.absent, [])
    const shape = whole.conversations.find((c: { kind: string }) => c.kind === "story")
    const { nodes, depth, turns, roots, branches, forks, failed, failedStages, missingTexts, head } = shape
    assert.deepEqual(
      [nodes, depth, turns, roots, branches, forks, failed, failedStages, missingTexts, head],
      [4, 3, 2, 1, 2, 1, 1, 1, 0, 3],
    )
    const [own] = (await asked(dir, "story.json")).result.conversations
    assert.equal(own.card, "竹林")
    assert.deepEqual({ ...own, card: null }, { ...shape, card: null }) // this library's shelf has no card to name it by
    const only = (await asked(dir, "library.db", "--chat", String(chat))).result
    assert.deepEqual(
      only.conversations.map((c: { id: number; failedTools: number }) => [c.id, c.failedTools]),
      [[chat, 1]],
    )
    assert.deepEqual(
      only.texts.largest.map((t: { hash: string }) => t.hash),
      [hashes.output, hashes.prompt],
    )
  }))

test("tree draws the branches, the head's line alone, or the branches that failed", () =>
  withFiles(async (dir) => {
    const drawn = (await told(dir, "story.json", "tree")).split("\n").slice(2, 6)
    assert.deepEqual(
      drawn.map((l) => l.slice(0, l.indexOf("  "))),
      ["* #0", "* #1", "│ ○ #2", "* #3"],
    )
    assert.match(drawn[2], /failed.*narrate upstream: quota exhausted/)
    assert.match(drawn[3], /HEAD/)
    const nodes = async (...flags: string[]) => (await asked(dir, "story.json", "tree", ...flags)).result.nodes
    const ids = async (...flags: string[]) => (await nodes(...flags)).map((n: { id: number }) => n.id)
    assert.deepEqual(await ids(), [0, 1, 2, 3])
    assert.deepEqual(await ids("--head"), [0, 1, 3])
    assert.deepEqual(await ids("--failed"), [0, 1, 2])
    const fork = (await nodes())[2]
    assert.deepEqual([fork.parent, fork.depth, fork.onHead, fork.leaves], [1, 1, false, 1])
  }))

test("a long quiet line is folded, and --full unfolds it", () =>
  withTempDir("tavern-inspect-", async (dir) => {
    const nodes = Array.from({ length: 5000 }, (_, id) => ({
      id,
      parent: id ? id - 1 : null,
      input: { text: `line ${id}` },
      proseStatus: "generated",
      reply: [],
    }))
    writeFileSync(join(dir, "long.json"), JSON.stringify({ snapshot: { nodes, head: 4999, next: 5000 } }))
    const folded = await told(dir, "long.json", "tree")
    assert.ok(folded.split("\n").length < 12)
    assert.match(folded, /#4999 .*HEAD/)
    assert.ok((await told(dir, "long.json", "tree", "--full")).split("\n").length > 5000)
  }))

test("turn reads every text a node names back by its hash, from a backup and from a library", () =>
  withFiles(async (dir, { story, chat }) => {
    for (const from of [["story.json"], ["library.db", "--story", String(story)]]) {
      const node = (await asked(dir, ...from, "turn", "1", "--full")).result
      assert.deepEqual([node.attachments[0].hash, node.attachments[0].found], [hashes.letter, true])
      assert.equal(node.attachments[0].text.text, letter)
      assert.equal(node.notes[0].text.text, noteBody)
      assert.deepEqual([node.troubles[0].where, node.troubles[0].message], ["lookup", "no answer in 30s"])
      const recalled = (await asked(dir, ...from, "turn", "#3")).result
      assert.equal(recalled.notes[0].text.text, noteBody)
    }
    for (const from of [["chat.json"], ["library.db", "--chat", String(chat)]]) {
      const node = (await asked(dir, ...from, "turn", "1", "--full")).result
      assert.equal(node.systemPrompt.text.text, longPrompt)
      const [read, gone] = node.steps.filter((s: { kind: string }) => s.kind === "tool")
      assert.equal(read.output.text, toolOutput)
      assert.deepEqual([gone.status, gone.error.code], ["failed", "ENOENT"])
    }
  }))

test("a long text is cut with its length said, and whole under --full", () =>
  withFiles(async (dir) => {
    const { text, chars, cut } = (await asked(dir, "story.json", "turn", "1")).result.attachments[0].text
    assert.deepEqual([cut, chars], [true, letter.length])
    assert.ok(letter.startsWith(text) && text.length < letter.length)
    assert.doesNotMatch(await told(dir, "story.json", "turn", "1"), /朱砂/)
    assert.match(await told(dir, "story.json", "turn", "1", "--full"), /朱砂/)
  }))

test("failed lists the nodes that failed, with the upstream's answer a library filed", () =>
  withFiles(async (dir, { story }) => {
    for (const file of ["story.json", "library.db"])
      assert.deepEqual(
        (await asked(dir, file, "failed")).result.nodes.map((n: { node: number }) => n.node),
        [2, 1],
      )
    const { result } = await asked(dir, "library.db", "failed", "--story", String(story), "--limit", "1", "--full")
    assert.deepEqual([result.total, result.shown], [2, 1])
    const [call] = result.nodes[0].calls
    const { code, detail } = call.troubles[0]
    assert.deepEqual([code, detail.status, detail.requestId], ["upstream", 429, "req_9"])
    assert.ok(call.request.text.includes(letter)) // the request's own texts are filed by hash, and are back in place
  }))

test("search finds words in prose, tools, named texts and failures; every word must be there", () =>
  withFiles(async (dir) => {
    type Hit = { kind: string; node: number; matches: { field: string }[] }
    const hits = async (file: string, ...words: string[]) =>
      (await asked(dir, file, "search", ...words)).result.hits.map((h: Hit) => [h.kind, h.node, h.matches[0].field])
    assert.deepEqual(await hits("library.db", "朱砂印"), [["story", 1, "attachment 旧信.txt"]])
    assert.deepEqual(await hits("story.json", "师父死在"), [["story", 1, "kept note 师父/剑"]])
    assert.deepEqual(await hits("chat.json", "PANIC:"), [["chat", 1, "tool read output"]])
    assert.deepEqual(await hits("chat.json", "玉佩", "Panic"), [["chat", 1, "tool read output"]])
    assert.deepEqual(await hits("library.db", "req_9"), [["story", 2, "failure of call narrate"]])
    assert.deepEqual(await hits("story.json", "发抖", "这把剑"), [["story", 3, "input"]])
    assert.deepEqual(await hits("story.json", "发抖", "absent"), [])
    assert.equal((await asked(dir, "story.json", "search", "他", "--limit", "1")).result.shown, 1)
  }))

test("blobs says who names a text, and blob gives it back exactly", () =>
  withFiles(async (dir, { story }) => {
    const { result } = await asked(dir, "library.db", "blobs", "--story", String(story))
    const kept = result.blobs.find((b: { hash: string }) => b.hash === hashes.letter)
    assert.deepEqual(kept.kinds.sort(), ["attachment", "call"])
    assert.deepEqual(
      kept.refs.map((r: { node: number }) => r.node),
      [1, 2],
    )
    assert.equal(await told(dir, "library.db", "blob", hashes.output.slice(0, 12)), toolOutput)
    assert.equal(await told(dir, "chat.json", "blob", hashes.output.toUpperCase()), toolOutput)
    assert.equal((await asked(dir, "story.json", "blob", hashes.note)).result.text, noteBody)
    assert.deepEqual(await refusal(dir, "story.json", "blob", "0000000000"), { code: 1, error: "not-in-file" })
  }))

test("a turn log answers in its own terms: records, attempts and the request each sent", () =>
  withFiles(async (dir) => {
    const { result } = await asked(dir, "turns.jsonl")
    assert.deepEqual([result.records, result.ends, result.failedAttempts], [3, { landed: 2, failed: 1 }, 2])
    assert.equal(result.usage.input, 2700)
    const failed = (await asked(dir, "turns.jsonl", "failed", "--full")).result.records
    assert.equal(failed.length, 1)
    assert.equal(failed[0].troubles[0].message, "quota exhausted") // the fault points at its attempt
    assert.equal(failed[0].attempts[1].request.text, '{"messages":["玉佩"]}')
    assert.equal((await asked(dir, "turns.jsonl", "search", "玉佩")).result.hits[0].line, 2)
    // a story and a chat may both have a #1
    assert.deepEqual(await refusal(dir, "turns.jsonl", "turn", "1"), { code: 2, error: "inspect-usage" })
    assert.equal((await asked(dir, "turns.jsonl", "turn", "1", "--chat", "2")).result.records[0].line, 3)
    // a line cut short by a crash costs that line alone
    writeFileSync(join(dir, "cut.jsonl"), readFileSync(join(dir, "turns.jsonl"), "utf8").slice(0, -40))
    const cut = (await asked(dir, "cut.jsonl")).result
    assert.deepEqual([cut.records, cut.broken], [2, 1])
  }))

test("a library is read without a byte changed or a file left beside it, from a directory nothing may write to", () =>
  withFiles(async (dir) => {
    const sealed = join(dir, "sealed")
    mkdirSync(sealed)
    const name = "a #1? 100%.db" // every one of these means something in a URI
    const file = join(sealed, name)
    copyFileSync(join(dir, "library.db"), file)
    const before = readFileSync(file)
    chmodSync(file, 0o444)
    chmodSync(sealed, 0o555)
    try {
      for (const args of [["summary"], ["tree", "--story", "1"], ["failed"], ["search", "剑"], ["blobs"]])
        await told(dir, file, ...args)
      assert.deepEqual(readdirSync(sealed), [name])
      assert.ok(before.equals(readFileSync(file)))
    } finally {
      chmodSync(sealed, 0o755)
    }
  }))

test("a library in use is read through its WAL while another connection holds the write lock", () =>
  withTempDir("tavern-inspect-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const writer = new Database(file)
    try {
      const id = data.stories.create(CardId.make("only-in-the-wal"))
      writer.exec("begin immediate; update story set title = 'not committed'")
      const wal = readFileSync(`${file}-wal`)
      const [story] = (await asked(dir, file, "--story", String(id))).result.conversations
      assert.deepEqual([story.card, story.title], ["only-in-the-wal", null])
      assert.ok(wal.equals(readFileSync(`${file}-wal`)))
      writer.exec("rollback")
    } finally {
      writer.close()
      data.close()
    }
  }))

test("--json is one value of a stated shape, and failures say their code and exit code", () =>
  withFiles(async (dir) => {
    const { result, ...head } = await asked(dir, "story.json", "tree", "--failed")
    assert.deepEqual(head, { format: "story", version: 8, command: "tree" })
    const { bytes, ...node } = result.nodes[2]
    assert.equal(typeof bytes, "number")
    assert.deepEqual(node, {
      id: 2,
      parent: 1,
      depth: 0,
      turn: 2,
      onHead: false,
      isHead: false,
      children: 0,
      status: "failed",
      sibling: null,
      tools: 0,
      failedTools: 0,
      media: 0,
      troubles: [{ where: "narrate", code: "upstream", message: "quota exhausted" }],
      excerpt: "他为何发抖？",
      leaves: 1,
    })
    const cases: [string[], number, string][] = [
      [["gone.json"], 1, "no-file"],
      [["story.json", "turn", "99"], 1, "not-in-file"],
      [["library.db", "--story", "99"], 1, "not-in-file"],
      [["library.db", "tree"], 2, "inspect-usage"], // two conversations: which?
      [["story.json", "turn"], 2, "inspect-usage"],
      [["story.json", "turn", "first"], 2, "inspect-usage"],
      [["story.json", "search", ""], 2, "inspect-usage"],
      [["story.json", "tidy"], 2, "inspect-usage"],
      [["story.json", "summary", "--head"], 2, "inspect-usage"],
      [["story.json", "--story", "1", "--chat", "1"], 2, "inspect-usage"],
    ]
    for (const [args, code, error] of cases) assert.deepEqual(await refusal(dir, ...args), { code, error })
  }))

test("what a file holds never reaches the terminal as a control sequence", () =>
  withFiles(async (dir) => {
    for (const args of [["summary"], ["tree"], ["turn", "1"], ["search", "我递上"]]) {
      const out = await told(dir, "story.json", ...args)
      assert.ok(!out.includes("\u001b"))
      assert.ok(out.includes("\\x1b[31m"))
    }
  }))

test("the thin entry gives the same answers and exit codes", () =>
  withFiles(async (dir) => {
    const entry = join(import.meta.dirname, "../bin/tavern-inspect.ts")
    const thin = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd: dir, encoding: "utf8" })
    for (const args of [
      ["library.db"],
      ["library.db", "tree", "--story", "1"],
      ["story.json", "turn", "1", "--full"],
      ["chat.json", "search", "玉佩", "--json"],
      ["turns.jsonl", "failed", "--limit=1"],
    ]) {
      const { status, stdout } = thin(...args)
      assert.equal(status, 0)
      assert.equal(stdout, await told(dir, ...args))
    }
    assert.deepEqual([thin("gone.json").status, thin("story.json", "turn").status, thin().status], [1, 2, 2])
    assert.equal(JSON.parse(thin("--json", "gone.json").stderr).error.code, "no-file")
  }))

test("consecutive chat steps report carried prefix deltas and flag prefix divergence", () =>
  withTempDir("tavern-inspect-prefix-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    try {
      const made = data.chats.create(
        {},
        {
          input: { text: "check env" },
          status: "generated",
          steps: [{ parts: [{ type: "text", text: "done" }] }],
        },
      )
      const h = L.hold(data.chatStore(made.chat.id))
      const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }
      const step0Msgs = [
        { role: "system" as const, content: "UNIQUE_SYSTEM_PROMPT_MARKER" },
        { role: "user" as const, content: "check env" },
      ]
      const step1Msgs = [
        {
          role: "system" as const,
          content: "UNIQUE_SYSTEM_PROMPT_MARKER",
          providerOptions: { anthropic: { cacheControl: { type: "ephemeral" as const } } },
        },
        { role: "user" as const, content: "check env" },
        { role: "assistant" as const, content: "STEP1_ASSISTANT_DELTA" },
      ]
      const step2Msgs = [
        { role: "system" as const, content: "MUTATED_SYSTEM_PROMPT" },
        { role: "user" as const, content: "check env" },
        { role: "assistant" as const, content: "STEP1_ASSISTANT_DELTA" },
        { role: "user" as const, content: "STEP2_USER_DELTA" },
      ]
      const n0 = NodeId.make(0)
      h.commit(
        L.replace(h.log, {
          id: n0,
          parent: null,
          input: { text: "check env" },
          status: "generated",
          steps: [{ parts: [{ type: "text", text: "done" }] }],
        }),
        {
          node: n0,
          calls: [
            { kind: "call", phase: "chat", step: 0, msgs: step0Msgs, out: [], usage, at: 1, ms: 10 },
            { kind: "call", phase: "chat", step: 1, msgs: step1Msgs, out: [], usage, at: 2, ms: 10 },
            { kind: "call", phase: "chat", step: 2, msgs: step2Msgs, out: [], usage, at: 3, ms: 10 },
          ],
        },
      )
      const json = (await asked(dir, file, "turn", "0", "--chat", String(made.chat.id), "--full")).result
      assert.equal(json.calls[0].prefix, null)
      assert.equal(json.calls[1].prefix.ofStep, 0)
      assert.equal(json.calls[1].prefix.shared, 2)
      assert.equal(json.calls[1].prefix.diverged, false)
      assert.equal(json.calls[1].prefix.added, 1)
      assert.match(json.calls[1].prefix.delta.text, /STEP1_ASSISTANT_DELTA/)
      assert.equal(json.calls[2].prefix.ofStep, 1)
      assert.equal(json.calls[2].prefix.shared, 0)
      assert.equal(json.calls[2].prefix.diverged, true)

      const text = await told(dir, file, "turn", "0", "--chat", String(made.chat.id), "--full")
      assert.match(text, /request \(\+1 after 2 carried from step 0\)/)
      assert.match(text, /prefix diverged at #1/)
      assert.equal(text.split("UNIQUE_SYSTEM_PROMPT_MARKER").length - 1, 1)
    } finally {
      data.close()
    }
  }))

test("what companions and outside tools made is told of each turn: by its record, a chat's call, or its text alone", () =>
  withTempDir("tavern-inspect-media-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const db = new Database(file)
    const [lamp, bell, map, old] = ["a", "b", "c", "d"].map((c) => c.repeat(64))
    try {
      const story = data.stories.create(CardId.make("ferry"))
      const picture = { itemId: "i1", agent: "companion:illustrator", hash: lamp, ext: "png", mime: "image/png" }
      const sound = { itemId: "s1", agent: "companion:voice", hash: bell, ext: "mp3", mime: "audio/mpeg" }
      const turn = {
        parent: null,
        input: { text: "看" },
        reply: [{ type: "text", text: "灯亮着。" }],
        proseStatus: "generated",
        theaters: {},
        generatedMedia: { illustrations: [{ ...picture, afterParagraph: 1, label: "渡口的灯" }], audio: [sound] },
      }
      db.query("insert into node(story,id,json) values (?,0,?)").run(story, JSON.stringify(turn))
      db.query("update story set head=0 where id=?").run(story)
      const drew = { toolCallId: "d", name: "mcp__lab__draw", input: {}, status: "completed" as const }
      const media = [{ hash: map, ext: "png", mime: "image/png", kind: "image" as const }]
      const parts = [{ type: "tool-call" as const, call: { ...drew, media } }]
      const chat = data.chats.create({}, { input: { text: "画" }, status: "generated", steps: [{ parts }] }).chat.id
      const blob = db.query("insert into media_blob values (?,?,?,4,1)")
      for (const [hash, ext, mime] of [
        [lamp, "png", "image/png"],
        [map, "png", "image/png"],
        [old, "png", "image/png"],
      ])
        blob.run(hash, ext, mime)
      db.query("insert into node_media values (?,0,?)").run(story, lamp)
      db.query("insert into node_media values (?,0,?)").run(chat, map)
      db.query("insert into legacy_node_media values (?,0,?)").run(story, old)

      const made = async (...args: string[]) =>
        (await asked(dir, file, "turn", "0", ...args)).result.media.map((m: Record<string, unknown>) => [
          m["kind"],
          m["from"],
          m["item"],
          m["hash"],
          m["held"],
        ])
      assert.deepEqual(await made("--story", String(story)), [
        ["image", "companion:illustrator", "i1", lamp, true],
        ["audio", "companion:voice", "s1", bell, false],
        ["image", "its text", null, old, true],
      ])
      assert.deepEqual(await made("--chat", String(chat)), [["image", "mcp__lab__draw", null, map, true]])
      const page = await told(dir, file, "turn", "0", "--story", String(story))
      assert.match(page, /渡口的灯/)
      assert.match(page, /audio · companion:voice · s1 .*not in the library/)
      assert.match(await told(dir, file, "summary", "--story", String(story)), /2 media/)
      assert.match(await told(dir, file, "tree", "--story", String(story)), /2 media/)
      assert.match(await told(dir, file, "search", "渡口的灯", "--story", String(story)), /companion:illustrator/)
    } finally {
      db.close()
      data.close()
    }
  }))
