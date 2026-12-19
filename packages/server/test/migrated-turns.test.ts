// A library played before #348 (v32) and opened after it: every turn a plan ran on carries the plan it ran under
// (sqlite-causal-nodes.ts), so it reads, is edited and is narrated again as a turn played now is. The greeting, laid
// with no plan, stays laid.
import { fake } from "@effect-tavern/provider"
import { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { Database } from "bun:sqlite"
import { Effect, Stream } from "effect"
import assert from "node:assert/strict"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { withTempDir } from "./helpers.ts"

const text = (s: string) => [{ type: "text", text: s }]
const bond = (value: number) => ({ op: "replace", path: "/bond", value })
const turn = { deliveries: [], read: [], theaters: {} }
const OLD = [
  {
    ...turn,
    id: 0,
    parent: null,
    input: { text: "" },
    opening: { patches: [bond(2)], events: [] },
    end: "end",
    reply: text("Opening."),
  },
  {
    ...turn,
    id: 1,
    parent: 0,
    input: { text: "go" },
    patches: [bond(4)],
    events: ["warm"],
    adjustPatch: [bond(5)],
    end: "end",
    reply: text("You go."),
    stages: { record: { status: "committed" } },
  },
  {
    ...turn,
    id: 2,
    parent: 1,
    input: { text: "on" },
    patches: [bond(6)],
    events: [],
    end: "end",
    reply: text("On."),
    stages: { record: { status: "committed" } },
  },
  // stopped before a word, its record never run
  { ...turn, id: 3, parent: 2, input: { text: "wait" }, patches: [], events: [], end: "stopped", reply: [] },
]

test("a v32 turn reads, is edited and is narrated again as a turn played now; its greeting stays laid", () =>
  withTempDir("tavern-migrated-turns-", async (dir) => {
    const file = join(dir, "tavern.db")
    const before = open(file)
    library({ data: before }).cards.install(chat, { via: "file" })
    before.close()
    const db = new Database(file)
    db.prepare("insert into story (id, card, head, next, updated) values (1, ?, 3, 4, 1)").run(chat.id)
    for (const n of OLD)
      db.prepare("insert into node (story, id, parent, json) values (1, ?, ?, ?)").run(
        n.id,
        n.parent,
        JSON.stringify(n),
      )
    db.exec(
      "alter table story drop column policy; alter table story drop column budget; alter table story add column dreaming integer; pragma user_version = 32",
    )
    db.close()

    const phases: string[] = []
    const model = fake((o) => {
      const d = readStage(o)
      phases.push(d.phase)
      return d.phase === "narrate" ? { text: "The tide turns." } : defaultAnswer(d)
    })
    const data = open(file)
    const lib = library({ data, model: () => model })
    const id = StoryId.make(1)
    const run = (action: unknown) =>
      Effect.runPromise(Stream.runCollect(lib.submit(id, action as never))).then((es) => {
        const failed = [...es].find((e) => e.kind === "error")
        assert.equal(failed, undefined, JSON.stringify(failed))
      })
    try {
      const s = lib.session(id)
      const nodeOf = (n: number) => s.log.nodes.get(NodeId.make(n))!
      assert.equal(nodeOf(0).frozenPlan, undefined, "the greeting was laid, no plan ran on it")
      // the stopped head owes its record: the reader's unsettled prompt reads its plan
      const head = s.projectTimeline(s.node(NodeId.make(3)))
      assert.deepEqual([head.plan?.record, head.stages?.record], [true, undefined])

      // its prose narrated again, in place, on the plan it ran under
      await run({ kind: "runStage", node: 3, stage: "narrate" })
      assert.deepEqual([nodeOf(3).proseStatus, s.log.nodes.size], ["generated", 4])

      // a middle turn's prose edited: a sibling recorded again over the player's words, as a planned turn's edit is
      phases.length = 0
      await run({ kind: "edit", node: 1, text: "I go." })
      const sibling = s.log.nodes.get(s.log.head!)!
      assert.deepEqual(
        [
          sibling.parent,
          sibling.sibling,
          sibling.proseStatus,
          sibling.frozenPlan?.record,
          sibling.stages?.record?.status,
        ],
        [0, "edit", "supplied", true, "committed"],
      )
      assert.ok(phases.includes("record"), JSON.stringify(phases))
      // the edited turn keeps what it held
      assert.deepEqual(
        [nodeOf(1).record, nodeOf(1).amendments],
        [{ patches: [bond(4)], events: ["warm"] }, [{ kind: "migrated", patches: [bond(5)] }]],
      )
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }))
