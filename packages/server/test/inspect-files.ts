// The files `tavern inspect` is tested on (inspect.test.ts, inspect-damaged.test.ts), each made by what writes it for
// real: a library through the store's own commits, the two backups from that library, a turn log through the logbook's
// file; and the command run on them.
//
// The story, card "wuxia", its head at #3:
//   #0 the greeting
//   #1 a letter attached, a note taken; its lookup failed and the turn went on
//   ├ #2 narrate refused upstream (HTTP 429), left off the head's line
//   └ #3 the retry, which recalled the note
// The chat: #0 with its system prompt apart, #1 with one tool call whose output is kept apart and one that failed.
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { CardId, ModelId, NodeId, ProviderId, type ObjectId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { Call, Turn } from "@effect-tavern/runtime/src/session.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { run } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { chatBackup, type ChatBackup } from "../src/export-chat.ts"
import { backup, type StoryBackup } from "../src/export.ts"
import { turnsFile, type TurnRecord } from "../src/logbook/file.ts"
import { withTempDir } from "./helpers.ts"

export const letter = `旧信：${"桥头的灯笼灭了三次。".repeat(200)}信末有朱砂印。`
export const noteBody = "他怕剑，因为师父死在剑下。"
export const longPrompt = "你是一位耐心的助手。".repeat(300)
export const toolOutput = `${"第 1 行\n".repeat(2000)}panic: 玉佩碎了\n`
export const hashes = {
  letter: hashUtf8(letter),
  note: hashUtf8(noteBody),
  prompt: hashUtf8(longPrompt),
  output: hashUtf8(toolOutput),
}

const n = (id: number) => NodeId.make(id)
const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
const quota = { code: "upstream", message: "quota exhausted", status: 429, requestId: "req_9" } as const
const base = { deliveries: [], read: [], theaters: {} } as const
const said = (text: string): Turn["reply"] => [{ type: "text", text }]

const lookupFailed: Call = {
  kind: "call",
  phase: "lookup",
  model: "small-model",
  msgs: [{ role: "user", content: "which lore?" }],
  out: null,
  usage: none,
  ms: 40,
  fault: { code: "upstream", message: "no answer in 30s" },
}
const narrated: Call = {
  kind: "call",
  phase: "narrate",
  model: "big-model",
  msgs: [{ role: "user", content: letter }], // long: filed by hash
  out: "他接过信。",
  usage: { input: 900, output: 40, cacheRead: 700, cacheWrite: 0 },
  ms: 2100,
}
const refused: Call = { ...narrated, out: null, usage: none, ms: 300, fault: quota }

const story = (data: ReturnType<typeof open>): StoryId => {
  const id = data.stories.create(CardId.make("wuxia"))
  const h = L.hold(data.store<Turn>(id))
  const add = (turn: Omit<Turn, "id">, calls: readonly Call[] = [], bodies = new Map<ObjectId, string>()) =>
    h.commit(L.add(h.log, turn), { node: h.log.next, calls, bodies })
  add({ ...base, parent: null, input: { text: "" }, proseStatus: "supplied", reply: said("暮春的雨刚歇。") })
  add(
    {
      ...base,
      parent: n(0),
      input: {
        text: "我递上\u001b[31m信。",
        attachments: [{ name: "旧信.txt", mediaType: "text/plain", hash: hashes.letter, preview: "旧信" }],
      },
      proseStatus: "generated",
      reply: said("他接过信。"),
      stages: { lookup: { status: "failed", code: "upstream", error: "no answer in 30s" } },
      noteOps: [
        {
          op: "upsert",
          note: { key: "师父/剑", summary: "怕剑", bodyHash: hashes.note, turnRefs: [n(1)], updatedAtTurn: n(1) },
        },
      ],
    },
    [lookupFailed, narrated],
    new Map([
      [hashes.letter, letter],
      [hashes.note, noteBody],
    ]),
  )
  add(
    {
      ...base,
      parent: n(1),
      input: { text: "他为何发抖？" },
      proseStatus: "failed",
      reply: [],
      stages: { narrate: { status: "failed", code: "upstream", error: quota.message } },
    },
    [refused],
  )
  add({
    ...base,
    parent: n(1),
    input: { text: "他为何发抖？" },
    proseStatus: "generated",
    reply: said("「这把剑……」"),
    recalledNotes: [{ key: "师父/剑", summary: "怕剑", bodyHash: hashes.note, turnRefs: [n(1)] }],
  })
  return id
}

const chat = (data: ReturnType<typeof open>): StoryId => {
  const run = {
    provider: ProviderId.make("relay"),
    model: ModelId.make("m"),
    hasSystemPrompt: true,
    systemPromptHash: hashes.prompt,
    windowCeiling: null,
  }
  const first: Omit<ChatTurn, "id"> = {
    parent: null,
    input: { text: "你好" },
    status: "generated",
    steps: [{ parts: [{ type: "text", text: "你好，要看日志吗？" }] }],
    run,
  }
  const made = data.chats.create({ systemPrompt: longPrompt }, first, new Map([[hashes.prompt, longPrompt]]))
  const h = L.hold(data.chatStore(made.chat.id))
  h.commit(
    L.add(h.log, {
      parent: n(0),
      input: { text: "读一下日志" },
      status: "generated",
      steps: [
        {
          parts: [
            { type: "reasoning", text: "先读文件" },
            {
              type: "tool-call",
              call: {
                toolCallId: "t1",
                name: "read",
                input: { path: "log.txt" },
                status: "completed",
                ms: 12,
                output: {
                  storage: "blob",
                  hash: hashes.output,
                  byteLength: Buffer.byteLength(toolOutput),
                  totalLines: 2001,
                  head: "第 1 行",
                  tail: "玉佩碎了",
                },
              },
            },
            {
              type: "tool-call",
              call: {
                toolCallId: "t2",
                name: "open",
                input: { path: "gone" },
                status: "failed",
                error: { code: "ENOENT", message: "no such file: gone" },
              },
            },
          ],
        },
        { parts: [{ type: "text", text: "日志里有一次崩溃。" }] },
      ],
      run,
    }),
    { node: h.log.next, calls: [], bodies: new Map([[hashes.output, toolOutput]]) },
  )
  return made.chat.id
}

interface Written {
  readonly file: string
  readonly story: number
  readonly chat: number
  readonly storyBackup: StoryBackup
  readonly chatBackup: ChatBackup
}
/** The library at `dir`/tavern.db, closed, and what its story and chat export as. */
const writeLibrary = (dir: string): Written => {
  const file = join(dir, "tavern.db")
  const data = open(file)
  try {
    const s = story(data)
    const c = chat(data)
    return {
      file,
      story: s,
      chat: c,
      storyBackup: backup({
        card: { id: "wuxia", title: "竹林" },
        story: data.stories.list(undefined, s)[0],
        snapshot: data.store<Turn>(s).read()!,
        notes: data.stories.blobs(s, [hashes.note]),
        attachments: data.stories.blobs(s, [hashes.letter]),
        theaters: [],
      }),
      chatBackup: chatBackup({
        chat: data.chats.get(c)!,
        snapshot: data.chatStore(c).read()!,
        blobs: data.chats.blobs(c, [hashes.prompt, hashes.output]),
      }),
    }
  } finally {
    data.close()
  }
}

const landed: TurnRecord = {
  at: "2026-11-18T14:02:11.000Z",
  story: 1,
  action: "advance",
  end: "landed",
  ms: 3000,
  node: 1,
  usage: { input: 900, output: 40, cacheRead: 700, cacheWrite: 0 },
  calls: [{ phase: "narrate", model: "big-model", ms: 2100, usage: narrated.usage }],
}
/** Three finished actions: one well, one refused upstream on its second attempt, one of a chat with the same node id. */
const writeLog = async (dir: string): Promise<string> => {
  const log = turnsFile(dir, (e) => {
    throw e
  })
  const attempt = {
    phase: "narrate",
    model: "big-model",
    url: "https://relay.invalid/v1/messages",
    status: 429,
    ms: 150,
    error: "quota exhausted",
  }
  log.add(landed)
  log.add({
    ...landed,
    at: "2026-11-18T14:05:00.000Z",
    end: "failed",
    node: 2,
    phase: "narrate",
    calls: [{ phase: "narrate", model: "big-model", ms: 300, usage: none, fault: { attempt: 2 } }],
    fault: { attempt: 2 },
    failedAttempts: [
      { ...attempt, attempt: 1, requestBody: '{"messages":["甲"]}' },
      { ...attempt, attempt: 2, requestBody: '{"messages":["玉佩"]}', requestId: "req_9" },
    ],
  })
  log.add({ ...landed, story: 2, action: "chat", at: "2026-11-18T14:09:00.000Z" })
  await log.flush()
  return join(dir, "turns.jsonl")
}

/** A directory with the four files, the library a copy alone: no process has it open and no `-wal` came with it. */
export const withFiles = (f: (dir: string, ids: { story: number; chat: number }) => Promise<void>) =>
  withTempDir("tavern-inspect-", async (dir) => {
    const home = join(dir, "home")
    mkdirSync(home)
    const w = writeLibrary(home)
    copyFileSync(w.file, join(dir, "library.db"))
    writeFileSync(join(dir, "story.json"), JSON.stringify(w.storyBackup, null, 2))
    writeFileSync(join(dir, "chat.json"), JSON.stringify(w.chatBackup))
    await writeLog(dir)
    await f(dir, w)
  })

const inspect = async (dir: string, args: readonly string[]) => {
  let out = ""
  let err = ""
  const code = await run(["inspect", ...args], {
    env: { DATA: join(dir, "no-tavern-here") },
    cwd: dir,
    home: dir,
    out: { write: (s) => void (out += s) },
    err: { write: (s) => void (err += s) },
  })
  return { out, err, code }
}
/** What a command that goes well prints. */
export const told = async (dir: string, ...args: string[]): Promise<string> => {
  const { out, err, code } = await inspect(dir, args)
  assert.equal(code, 0, `${args.join(" ")}: ${err}`)
  return out
}
/** Its one JSON value. */
export const asked = async (dir: string, ...args: string[]) => {
  const lines = (await told(dir, "--json", ...args)).split("\n")
  assert.deepEqual([lines.length, lines[1]], [2, ""])
  return JSON.parse(lines[0])
}
/** How a command that does not go well ends: its exit code, and the error's own code. */
export const refusal = async (dir: string, ...args: string[]) => {
  const { out, err, code } = await inspect(dir, ["--json", ...args])
  assert.equal(out, "")
  return { code, error: JSON.parse(err).error.code }
}
