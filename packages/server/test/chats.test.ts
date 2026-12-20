import { test } from "vite-plus/test"
// A free chat's rows (sqlite-chats.ts, #352): created with its first node in one transaction, listed and searched
// apart from the stories, its title, star and settings patched (a setting replaced whole or taken off; only a settings
// change moves it up), the incident grant the host's alone, its log written as log.ts's Store with the calls each
// change files and the blobs its nodes name (tool_ref), each blob read by hash within its own chat and gone with the
// last node anywhere that names it.
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import type { ChatIncidentGrant, ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { CardId, ModelId, NodeId, ObjectId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { open } from "../src/data.ts"
import { withTempDir } from "./helpers.ts"

const call: ChatCall = {
  kind: "call",
  phase: "chat",
  step: 0,
  out: null,
  msgs: [],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  ms: 0,
  at: 0,
}
const prompt = "你是一位耐心的助手。".repeat(500)
const promptHash = hashUtf8(prompt)
const output = "第 1 行\n".repeat(4000)
const outputHash = hashUtf8(output)
const run = {
  provider: ProviderId.make("relay"),
  model: ModelId.make("m"),
  hasSystemPrompt: true,
  systemPromptHash: promptHash,
  windowCeiling: null,
}
const plain = { input: { text: "你好" }, status: "pending", steps: [] } as const
const first = { ...plain, run } as const
const grant: ChatIncidentGrant = {
  conversationId: StoryId.make(1),
  nodeId: NodeId.make(0),
  callSeq: 3,
  boundAt: 1,
  frozenEvidence: {
    request: {
      phase: "narrate",
      wrap: false,
      messageCount: 0,
      roleCounts: {},
      totalChars: 0,
      messages: [],
      toolNames: [],
    },
  },
}

test("a chat is created with its first node, lives beside the stories, and keeps its blobs with its nodes", () =>
  withTempDir("tavern-chats-", (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const blobs = () => {
      const raw = new Database(file, { readonly: true })
      try {
        return (raw.query("select hash from blob where hash in (?, ?)").values(promptHash, outputHash) as string[][])
          .map(([h]) => h)
          .sort()
      } finally {
        raw.close()
      }
    }
    try {
      const story = data.stories.create(CardId.make("wuxia"))
      const { chat, node } = data.chats.create({ systemPrompt: "短" }, first, new Map([[promptHash, prompt]]))
      assert.deepEqual(chat, {
        kind: "chat",
        id: StoryId.make(story + 1),
        incident: null,
        card: null,
        title: null,
        starred: false,
        settings: { systemPrompt: "短" },
        updated: chat.updated,
        turns: 1,
        last: { text: "你好" },
        first: { text: "你好" },
      })
      assert.deepEqual(node, { ...first, id: 0, parent: null })
      // apart: a chat is no story, a story no chat
      assert.deepEqual(
        data.stories.list().map((s) => s.id),
        [story],
      )
      assert.equal(data.stories.get(chat.id), undefined)
      assert.equal(data.chats.get(story), undefined)
      assert.deepEqual(data.chats.list(), [chat])

      const h = L.hold(data.chatStore(chat.id))
      assert.deepEqual(L.snapshot(h.log), { nodes: [node], head: 0, next: 1 })
      h.commit(
        L.amend(h.log, NodeId.make(0), {
          status: "generated",
          steps: [{ parts: [{ type: "text", text: "庙里有个老和尚。" }] }],
        }),
        { node: NodeId.make(0), calls: [call] },
      )
      const tool: Omit<ChatTurn, "id"> = {
        parent: NodeId.make(0),
        input: { text: "读一下日志" },
        status: "generated",
        steps: [
          {
            parts: [
              {
                type: "tool-call",
                call: {
                  toolCallId: "t1",
                  name: "read",
                  input: {},
                  status: "completed",
                  output: {
                    storage: "blob",
                    hash: outputHash,
                    byteLength: output.length,
                    totalLines: 4000,
                    head: "第",
                    tail: "行",
                  },
                },
              },
            ],
          },
        ],
      }
      h.commit(L.add(h.log, tool), { node: h.log.next, calls: [], bodies: new Map([[outputHash, output]]) })
      // a fresh holder over the same rows is the same log
      assert.deepEqual(L.snapshot(L.hold(data.chatStore(chat.id)).log), L.snapshot(h.log))
      assert.deepEqual(Object.keys(data.calls(chat.id).list()), ["0"])
      assert.deepEqual(data.chats.get(chat.id)?.turns, 2)
      // its last line follows the head; its first is the line it opened on, the name it keeps as it grows
      assert.deepEqual(
        [data.chats.get(chat.id)?.first, data.chats.get(chat.id)?.last],
        [{ text: "你好" }, { text: "读一下日志" }],
      )
      const bogus = ObjectId.make("0".repeat(64))
      for (const read of [
        (hs: ObjectId[]) => data.chats.blobs(chat.id, hs),
        (hs: ObjectId[]) => data.chatStore(chat.id).readBlobs(hs),
      ])
        assert.deepEqual(
          read([promptHash, outputHash, bogus]),
          new Map([
            [promptHash, prompt],
            [outputHash, output],
          ]),
        )
      assert.equal(data.chats.blobs(story, [promptHash]).size, 0) // only within the chat whose node names it

      // search: chats and stories each their own
      assert.deepEqual(
        data.chats.search("老和尚").map((hit) => [hit.id, hit.kind]),
        [[chat.id, "reply"]],
      )
      assert.deepEqual(
        data.chats.search("读一下").map((hit) => [hit.id, hit.kind]),
        [[chat.id, "input"]],
      )
      assert.deepEqual(data.stories.search(undefined, "读一下"), [])

      // a blob goes with the last node anywhere that names it
      h.commit(L.drop(h.log, NodeId.make(1)))
      assert.deepEqual(blobs(), [promptHash].sort())
      const other = data.chats.create({}, first, new Map([[promptHash, prompt]])).chat
      assert.equal(data.chats.del(chat.id), true)
      assert.deepEqual(blobs(), [promptHash])
      assert.equal(data.chats.blobs(other.id, [promptHash]).get(promptHash), prompt)
      assert.deepEqual(data.chats.delMany([story, other.id, StoryId.make(99)]), [other.id])
      assert.deepEqual(blobs(), [])
      assert.equal(data.chats.del(story), false)
      assert.deepEqual(
        data.stories.list().map((s) => s.id),
        [story],
      )
    } finally {
      data.close()
    }
  }))

test("a chat's title, star and settings patch; the incident grant is the host's alone", () => {
  const data = open(":memory:")
  try {
    const story = data.stories.create(CardId.make("wuxia"))
    const { chat } = data.chats.create({ systemPrompt: "短", effort: "low" }, plain)
    const renamed = data.chats.patch(chat.id, { title: "调试", starred: true })!
    assert.deepEqual([renamed.title, renamed.starred, renamed.updated], ["调试", true, chat.updated])
    const set = data.chats.patch(chat.id, { settings: { effort: "high", window: { ceiling: 8000 } } })!
    assert.deepEqual(set.settings, { systemPrompt: "短", effort: "high", window: { ceiling: 8000 } })
    assert.ok(set.updated > chat.updated)
    // each setting as it is stored (chat.ts normalizeChatSettingsPatch): no ceiling and a blank prompt take theirs off
    const off = data.chats.patch(chat.id, {
      settings: { effort: null, systemPrompt: "  ", window: { ceiling: null } },
    })!
    assert.deepEqual(off.settings, {})
    data.chats.patch(chat.id, { settings: { window: { ceiling: 8000 } } })
    assert.equal(data.chats.patch(story, { title: "不是对话" }), undefined)
    assert.equal(data.stories.get(story)?.title, null)

    assert.equal(data.chats.grant(chat.id), null)
    assert.equal(data.chats.bindGrant(chat.id, grant), true)
    assert.deepEqual(data.chats.grant(chat.id), grant)
    // no settings patch reaches the grant, whatever it carries
    data.chats.patch(chat.id, { settings: { chat_grant: null, grant: null } as never })
    assert.deepEqual(data.chats.grant(chat.id), grant)
    assert.deepEqual(data.chats.get(chat.id)?.settings, { window: { ceiling: 8000 } })
    assert.equal(data.chats.bindGrant(story, grant), false)
    assert.equal(data.chats.grant(story), undefined)
    assert.equal(data.chats.bindGrant(chat.id, null), true)
    assert.equal(data.chats.grant(chat.id), null)
  } finally {
    data.close()
  }
})
