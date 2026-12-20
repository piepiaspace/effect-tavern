import { test } from "vite-plus/test"
// A free chat's store held in memory (chat-store.ts, #352): its log written change by change, and the blobs its nodes
// name kept only while a node names them; saved as JSON and back as the same store.
import assert from "node:assert/strict"
import type { ChatTurn } from "../src/chat.ts"
import { createChatStore } from "../src/chat-store.ts"
import { ModelId, NodeId, ObjectId, ProviderId } from "../src/ids.ts"
import * as L from "../src/log.ts"
import { hashUtf8 } from "../src/storage.ts"

const prompt = "长长的系统提示。".repeat(800)
const hash = hashUtf8(prompt)
const turn = (parent: NodeId | null, named: boolean): Omit<ChatTurn, "id"> => ({
  parent,
  input: { text: "你好" },
  status: "generated",
  steps: [{ parts: [{ type: "text", text: "嗯。" }] }],
  ...(named && {
    run: {
      provider: ProviderId.make("p"),
      model: ModelId.make("m"),
      hasSystemPrompt: true,
      systemPromptHash: hash,
      windowCeiling: null,
    },
  }),
})

test("a memory chat store keeps a blob while a node names it, and saves and loads as the same store", () => {
  const store = createChatStore()
  assert.equal(store.read(), undefined)
  const h = L.hold(store)
  const stray = hashUtf8("没有节点提到它")
  h.commit(L.add(h.log, turn(null, true)), {
    node: NodeId.make(0),
    calls: [],
    bodies: new Map([
      [hash, prompt],
      [stray, "没有节点提到它"],
    ]),
  })
  assert.deepEqual(store.readBlobs([hash, stray]), new Map([[hash, prompt]]))
  h.commit(L.add(h.log, turn(NodeId.make(0), true)))
  const saved = JSON.parse(JSON.stringify(store.toJSON()))
  const back = createChatStore(saved)
  assert.deepEqual(back.read(), store.read())
  assert.deepEqual(back.readBlobs([hash]), new Map([[hash, prompt]]))
  // the blob outlives one node that names it, and goes with the last
  h.commit(L.drop(h.log, NodeId.make(1)))
  assert.equal(store.readBlobs([hash]).get(hash), prompt)
  h.commit(L.amend(h.log, NodeId.make(0), { run: undefined }))
  assert.deepEqual(store.readBlobs([hash]), new Map())
  assert.deepEqual(store.toJSON().bodies, {})
  assert.equal(back.readBlobs([ObjectId.make(hash)]).size, 1) // the saved copy is its own
})
