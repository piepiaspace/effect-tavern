// History past the narrator reads through the model transcript (runtime history.ts): the evidence port's search and
// window, in memory and in SQLite alike, and the Markdown export never carry the line of a turn that failed or was never
// narrated, and a step with no prose is read by what it told.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { createMemoryEvidencePort } from "@effect-tavern/runtime/src/context-engine/memory-port.ts"
import { CardId, NodeId, ProductId } from "@effect-tavern/runtime/src/ids.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { open } from "../src/data.ts"
import { markdown } from "../src/export.ts"

const node = (id: number, input: Turn["input"], prose: string, more: Partial<Turn> = {}): Turn => ({
  id: NodeId.make(id),
  parent: id === 0 ? null : NodeId.make(id - 1),
  seed: id,
  input,
  deliveries: [],
  read: [],
  proseStatus: prose ? "generated" : "omitted",
  reply: prose ? [{ type: "text", text: prose }] : [],
  theaters: {},
  ...more,
})
const line: Turn[] = [
  node(0, { text: "" }, "雾港起雾了。"),
  node(1, { text: "问路", note: "轻声" }, "船夫指向井边。"),
  // a turn that failed before a word: its line never came to pass
  node(2, { text: "去找钥匙", note: "快一点" }, "", { proseStatus: "failed" }),
  // a step with no prose: what it told
  node(3, { text: "" }, "", {
    pre: { patches: [], events: [], narrative: ["铜钟响了三声。"] },
    facts: "钥匙沉在井底。",
  }),
  node(4, { text: "下井" }, "井水冰冷，钥匙在手。"),
]

const ports = () => {
  const data = open(":memory:")
  const cardId = CardId.make("c-history")
  const card: Card = { id: cardId, title: "雾港", fiction: [], greetings: [], lore: [], guard: [] }
  data.cards.put(
    card,
    {
      hasPlayerCharacter: false,
      fields: false,
      logic: false,
      theaters: false,
      lore: false,
      openings: false,
      tokens: 0,
    },
    { via: "file" },
  )
  const storyId = data.stories.create(cardId)
  const store = data.store<Turn>(storyId)
  let log = Log.of<Turn>()
  for (const t of line) {
    const [next, change] = Log.add(log, t)
    log = next
    store.write(change, log)
  }
  return { data, ports: { sqlite: data.evidence(storyId), memory: createMemoryEvidencePort(() => log) } }
}

test("search and window, in SQLite and in memory, read a failed turn's line nowhere and a silent step by what it told", () => {
  const { data, ports: both } = ports()
  try {
    for (const [name, port] of Object.entries(both)) {
      const anchorNodeId = NodeId.make(4)
      const hits = (query: string) =>
        port.searchHistory({ anchorNodeId, query }).hits.map((h) => [Number(h.nodeId), h.kind])
      assert.deepEqual(
        hits("钥匙"),
        [
          [4, "reply"],
          [3, "told"],
        ],
        name,
      )
      assert.deepEqual(hits("快一点"), [], name)
      assert.deepEqual(hits("轻声"), [[1, "note"]], name)
      const win = port.readHistoryWindow({ anchorNodeId, aroundNodeId: NodeId.make(2), before: 1, after: 1 })
      assert.deepEqual(
        win.turns.map(({ nodeId, input, note, told, prose }) => ({ id: Number(nodeId), input, note, told, prose })),
        [
          { id: 1, input: "问路", note: "轻声", told: undefined, prose: "船夫指向井边。" },
          { id: 2, input: "", note: undefined, told: undefined, prose: "" },
          { id: 3, input: "", note: undefined, told: ["铜钟响了三声。", "钥匙沉在井底。"], prose: "" },
        ],
        name,
      )
    }
  } finally {
    data.close()
  }
})

test("the reading copy keeps what a silent step told and leaves out the line of a turn that never came to pass", () => {
  const story = {
    id: 1,
    card: CardId.make("c"),
    title: "雾港",
    starred: false,
    policy: null,
    budget: null,
    persona: null,
    pack: null,
    updated: 0,
    turns: 3,
    last: { text: "下井" },
  }
  const md = markdown(
    {
      card: { id: "c", title: "雾港卡" },
      story: story as never,
      notes: new Map(),
      snapshot: { nodes: line, head: NodeId.make(4), next: NodeId.make(5) },
      theaters: [{ id: ProductId.make("inner"), label: "心声" }],
    },
    new Date("2026-12-18T00:00:00Z"),
  )
  assert.equal(
    md.split("---\n\n")[1],
    [
      "雾港起雾了。",
      "> 问路\n>\n> （场外指导）轻声",
      "船夫指向井边。",
      "铜钟响了三声。",
      "钥匙沉在井底。",
      "> 下井",
      "井水冰冷，钥匙在手。",
    ].join("\n\n") + "\n",
  )
})
