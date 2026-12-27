import { stageView } from "../src/context-engine/stage-view.ts"
// Code Mode's `host.history.recent()` reads the model transcript, as the narrator does: a run of steps with no prose is
// one entry of what they told, so it never pushes the dialogue out, and a turn that never ran shows no line.
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { createOffstageHost } from "../src/context-engine/host.ts"
import { NodeId } from "../src/ids.ts"
import type { Turn } from "../src/journal.ts"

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

test("ten steps with no prose and a failed turn leave the dialogue in host.history.recent()", () => {
  const path = [
    node(0, { text: "" }, "Fog on the harbour."),
    node(1, { text: "Ask the way", note: "softly" }, "The ferryman points at the well."),
    ...Array.from({ length: 10 }, (_, i) =>
      node(i + 2, { text: "" }, "", { pre: { patches: [], events: [], narrative: [`The bell strikes ${i + 1}.`] } }),
    ),
    node(12, { text: "Climb down" }, "", { proseStatus: "failed" }),
  ]
  const { tools } = createOffstageHost({
    capabilities: new Set(["history"]),
    view: stageView({
      anchorNodeId: NodeId.make(12),
      anchorPath: path,
      evidence: {
        searchHistory: () => assert.fail(),
        readHistoryWindow: () => assert.fail(),
        readNoteBodies: () => new Map(),
      },
      notes: new Map(),
      state: {},
      derived: {},
    }),
  })
  const recent = (tools["history.recent"] as (a: readonly unknown[]) => unknown)([3]) as {
    nodeId: number
    turn: number
    input: string
    note?: string
    told?: string[]
    prose: string
  }[]
  assert.deepEqual(recent, [
    { nodeId: 0, turn: 0, input: "", prose: "Fog on the harbour." },
    { nodeId: 1, turn: 1, input: "Ask the way", note: "softly", prose: "The ferryman points at the well." },
    {
      nodeId: 12,
      turn: 2,
      input: "",
      told: Array.from({ length: 10 }, (_, i) => `The bell strikes ${i + 1}.`),
      prose: "",
    },
  ])
})
