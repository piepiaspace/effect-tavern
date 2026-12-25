// Attachments kept apart from their lines (v46, sqlite-refs.ts): what an older library's become, who reads a body, how
// one leaves by hand or by age, and the pages it gives back.
import assert from "node:assert/strict"
import { statSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { storedInput } from "@effect-tavern/runtime/src/attachment-cas.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { MAX_HISTORY_ATTACHMENT_BYTES, type PromptInput } from "@effect-tavern/runtime/src/prompt-input.ts"
import { Busy } from "@effect-tavern/runtime/src/run-gate.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { backup } from "../src/export.ts"
import { library, type Library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { call, turns } from "./chat-driver.ts"
import { collect, withTempDir } from "./helpers.ts"
import { asV43 } from "./v34.ts"

const DAY = 86_400_000
const LARGE = `LARGE ${"雨".repeat(MAX_HISTORY_ATTACHMENT_BYTES)}`
const line = (text: string): PromptInput => ({
  text: "看",
  attachments: [{ name: "log.txt", mediaType: "text/plain", text }],
})
const kept = (text: string) => storedInput(line(text), new Map())
const card = {
  id: "harbor",
  title: "Harbor",
  fiction: [{ id: "dock", text: "Fog over the dock." }],
  greetings: [{ text: "The ferry waits." }],
  lore: [],
  guard: [],
  pipeline: { lookup: false, polish: false, record: false, theater: false, offstage: false },
}

const harness = (
  fn: (t: {
    lib: Library
    data: ReturnType<typeof open>
    db: Database
    file: string
    asked: FakeCall[]
    answer: (reply: (o: FakeCall) => FakeReply | Promise<FakeReply>) => void
  }) => Promise<void>,
) =>
  withTempDir("attachments-", async (dir) => {
    const file = join(dir, "library.db")
    const data = open(file)
    const db = new Database(file)
    const asked: FakeCall[] = []
    let reply: (o: FakeCall) => FakeReply | Promise<FakeReply> = () => ({ text: "Read." })
    const lib = library({ data, model: () => fake(turns((o) => (asked.push(o), reply(o)))) })
    try {
      await fn({ lib, data, db, file, asked, answer: (f) => (reply = f) })
      assert.deepEqual(db.query("pragma foreign_key_check").all(), [])
    } finally {
      lib.abort()
      db.close()
      data.close()
    }
  })
const openChat = async (lib: Library, input: PromptInput, settings = {}) => {
  const frames = await collect(lib.chats.open({ input, settings }))
  const created = frames.find((f) => f.kind === "created")
  assert.ok(created?.kind === "created")
  return created.conversation
}
const age = (db: Database, text: string, days: number) =>
  db.query("update blob set created_at = ? where hash = ?").run(Date.now() - days * DAY, hashUtf8(text))
const filed = (db: Database, text: string) =>
  db.query("select 1 from blob where hash = ?").values(hashUtf8(text)).length === 1

test("a library from before v44 opens with each text under its hash, and a row's copies as its line keeps them", () =>
  withTempDir("attachments-v43-", (dir) => {
    const file = join(dir, "library.db")
    open(file).close()
    const db = new Database(file)
    asV43(db)
    const text = "潮".repeat(500)
    const [whole, cut] = [JSON.stringify(line(text)), JSON.stringify(line(text.slice(0, 160)))]
    const node = `{"id":0,"parent":null,"input":${whole},"status":"generated","steps":[],"reply":[]}`
    db.query(
      `insert into story (id, kind, card, updated, chat, head, next, turns, last_input, first_input) values
       (1, 'chat', null, 1, '{}', 0, 1, 1, ?1, ?2), (2, 'story', 'harbor', 1, null, 0, 1, 1, ?1, null)`,
    ).run(cut, whole)
    db.query("insert into node (story, id, parent, json) values (1, 0, null, ?1), (2, 0, null, ?1)").run(node)
    db.close()

    const data = open(file)
    try {
      const [chat, story] = [StoryId.make(1), StoryId.make(2)]
      const row = data.chats.get(chat)
      assert.deepEqual([row?.last, row?.first], [kept(text), kept(text)])
      assert.deepEqual(data.stories.list(undefined, story)[0].last, kept(text))
      for (const store of [data.chatStore(chat), data.store(story)])
        assert.deepEqual((store.read()!.nodes[0] as { input?: unknown }).input, kept(text))
      const hash = hashUtf8(text)
      assert.equal(data.chats.blobs(chat, [hash]).get(hash), text)
      assert.equal(data.stories.blobs(story, [hash]).get(hash), text)
      assert.ok(!data.stories.hasBlob(chat, hash) && !data.chats.hasBlob(story, hash)) // each by its own kind
    } finally {
      data.close()
    }
  }))

test("a chat's first line files its text; past what goes back whole, the model reads it by hash", () =>
  harness(async ({ lib, asked, answer }) => {
    const id = await openChat(lib, line(LARGE), { mode: "agent" })
    assert.ok(!asked[0].prompt.some((m) => fakeText(m).includes(LARGE)))
    const firstPrompt = asked[0].prompt.map(fakeText).join("\n")
    assert.ok(firstPrompt.includes(hashUtf8(LARGE)) && firstPrompt.includes('read_with="read_output"'))
    const view = lib.chats.get(id)
    assert.deepEqual([view.nodes[0].input, view.chat.first, view.chat.last], [kept(LARGE), kept(LARGE), kept(LARGE)])
    assert.equal(lib.chats.exported(id)?.blobs.get(hashUtf8(LARGE)), LARGE)

    asked.length = 0
    answer(() => (asked.length === 1 ? call("read_output", { hash: hashUtf8(LARGE) }, "read") : { text: "雨。" }))
    await collect(lib.chats.command(id, { kind: "send", input: { text: "那份文件呢？" } }))
    assert.ok(asked[0].prompt.map(fakeText).join("\n").includes('omitted="true"'))
    assert.ok(JSON.stringify(asked[1].prompt.at(-1)).includes("雨".repeat(200)))
  }))

test("one attachment leaves by hand, its line's words kept, its text with the last line naming it; never during a run", () =>
  harness(async ({ lib, db, asked, answer }) => {
    lib.cards.install(card, { via: "file" })
    const text = "雾".repeat(400)
    const [story, other] = [lib.stories.create(lib.cards.list()[0].id), lib.stories.create(lib.cards.list()[0].id)]
    const release = Promise.withResolvers<FakeReply>()
    answer(() => release.promise)
    const running = collect(lib.submit(story, { kind: "advance", input: line(text) }))
    const node = lib.session(story).log.head!
    assert.throws(() => lib.stories.removeAttachment(story, node, hashUtf8(text)), Busy)
    release.resolve({ text: "The fog lifts." })
    await running
    assert.ok(asked[0].prompt.some((m) => fakeText(m).includes(text)))
    assert.deepEqual(Object.values(backup(lib.stories.export(story)!).attachments), [text])

    const api = handle(lib)
    const at = (id: StoryId, init?: RequestInit) =>
      api(new Request(`http://tavern.local/stories/${id}/blobs/${hashUtf8(text)}`, init))
    const read = await at(story)
    assert.equal(await read.text(), text)
    const etag = read.headers.get("etag")!
    assert.equal((await at(story, { headers: { "if-none-match": etag } })).status, 304)
    assert.equal((await at(other, { headers: { "if-none-match": etag } })).status, 404)

    const chat = await openChat(lib, line(text))
    const remove = () =>
      api(
        new Request(`http://tavern.local/stories/${story}/nodes/${node}/attachments/${hashUtf8(text)}`, {
          method: "DELETE",
        }),
      )
    const removed = await remove()
    assert.deepEqual(((await removed.json()) as { node: { input: unknown } }).node.input, { text: "看" })
    assert.deepEqual(lib.stories.list()[0].last ?? {}, { text: "看" })
    assert.equal((await remove()).status, 404)
    assert.equal((await at(story)).status, 404)
    assert.ok(filed(db, text)) // the chat's line still names it
    lib.chats.removeAttachment(chat, lib.chats.get(chat).nodes[0].id, hashUtf8(text))
    assert.ok(!filed(db, text))
  }))

test("a reclaim takes old large attachments off idle conversations, not one at work, and gives the disk back", () =>
  harness(async ({ lib, data, db, file, answer }) => {
    const id = await openChat(lib, line(LARGE))
    await openChat(lib, line("small"))
    const [strip, size] = [{ stripAttachmentsOlderThanDays: 30 }, () => statSync(file).size]
    age(db, "small", 40)
    age(db, LARGE, 40)
    assert.deepEqual(
      (({ attachmentCount, oldLargeAttachmentCount }) => [attachmentCount, oldLargeAttachmentCount])(
        lib.storage.stats(),
      ),
      [2, 1],
    )

    const release = Promise.withResolvers<FakeReply>()
    answer(() => release.promise)
    const running = collect(lib.chats.command(id, { kind: "retry", node: lib.chats.get(id).nodes[0].id }))
    assert.equal(lib.storage.stats().oldLargeAttachmentCount, 0) // sent again just now
    age(db, LARGE, 40)
    assert.equal(lib.storage.reclaim(strip).strippedAttachments, 0)
    release.resolve({ text: "Again." })
    await running

    const before = lib.chats.get(id)
    const disk = size()
    const result = lib.storage.reclaim(strip)
    assert.equal(result.strippedAttachments, 2) // the line and its retry
    assert.deepEqual([result.stats.oldLargeAttachmentCount, result.stats.freeBytes], [0, 0])
    assert.ok(result.reclaimedBytes > MAX_HISTORY_ATTACHMENT_BYTES && size() < disk)
    const after = lib.chats.get(id)
    assert.deepEqual(
      after.nodes.map((n) => n.input),
      [{ text: "看" }, { text: "看" }],
    )
    assert.deepEqual([after.chat.first, after.chat.last], [{ text: "看" }, { text: "看" }])
    assert.notEqual(after.revision, before.revision)
    assert.ok(filed(db, "small"))

    // a compaction that fails leaves no session holding what is gone
    answer(() => ({ text: "Read." }))
    const failing = library({
      data: {
        ...data,
        storage: {
          ...data.storage,
          compact: () => {
            throw new Error("disk full")
          },
        },
      },
      model: () => fake(() => ({ text: "Read." })),
    })
    const again = await openChat(failing, line(LARGE))
    age(db, LARGE, 40)
    assert.throws(() => failing.storage.reclaim(strip), /disk full/)
    assert.deepEqual(failing.chats.get(again).nodes[0].input, { text: "看" })
  }))
