import { resolveAgents } from "../src/agents/index.ts"
import { it } from "@effect/vitest"
import { fake, fakeText } from "@effect-tavern/provider"
import assert from "node:assert/strict"
import { Effect, Stream } from "effect"
import type { Hat } from "../src/fragment.ts"
import { HatId, PackId } from "../src/ids.ts"
import { prose } from "../src/journal.ts"
import type { Rows } from "../src/layer.ts"
import { makeSignal } from "../src/pipeline/signal.ts"
import { previewNarrate } from "../src/preview.ts"
import { makeSession, outcome } from "../src/session.ts"
import { chat } from "./cards/index.ts"

const hat: Hat = {
  id: HatId.make("prefill"),
  name: "Prefill",
  narrate: { head: [{ role: "system", text: "HAT_HEAD" }], tail: [{ role: "assistant", text: "HAT_START" }] },
}
const rows: Rows = {
  pack: {
    id: PackId.make("craft"),
    name: "Craft",
    entries: [
      { id: "setting", activation: "always", text: "PACK_FRAME" },
      { id: "ending", activation: "always", at: "tail", text: "PACK_TAIL" },
    ],
  },
}
const card = {
  ...chat,
  fiction: [{ id: "place", text: "CARD_FICTION" }],
  pipeline: { lookup: false, narrate: true, record: false, theater: false, polish: false, offstage: false },
} as const
const agents = resolveAgents({
  "builtin:narrator": {
    packs: { narrate: true },
    works: { narrate: { hat: hat.id, userAdditions: "AUTHOR_MARK" } },
  },
})
const connection = { prefill: false, tools: true, reasoningBack: false, hatId: hat.id }
it.effect("a prefill hat stays out of Agent preview and play while fiction and the writing pack stay in", () =>
  Effect.gen(function* () {
    const preview = previewNarrate({ facet: "card", card, rows, hat, agents, connection, input: { text: "Look." } })
    assert.equal(preview.connection.hatId, hat.id)
    assert.equal(preview.connection.execution, "agent")
    assert.equal(preview.connection.deliver, undefined)
    assert.ok(preview.traces.some((t) => t.spans.some((s) => s.source.path === "harness.narrate.agent")))
    assert.equal(preview.wireError, undefined)
    let sent = ""
    const s = makeSession({
      agents: () => agents,
      card,
      rows: () => rows,
      hat: (id) => (id === hat.id ? hat : undefined),
      model: () =>
        fake((o) => {
          sent = o.prompt.map(fakeText).join(" ")
          return { text: "checking", toolCalls: [{ name: "deliver", input: { text: "Rain." } }] }
        }),
    })
    const root = yield* outcome(s.perform({ kind: "greet", greeting: 0 }))
    const t = yield* outcome(s.perform({ kind: "advance", parent: root.id, input: { text: "Look." } }))
    assert.equal(prose(t), "Rain.")
    for (const text of [sent, JSON.stringify(preview.messages)]) {
      assert.doesNotMatch(text, /HAT_START/)
      for (const mark of ["HAT_HEAD", "AUTHOR_MARK", "PACK_FRAME", "CARD_FICTION", "PACK_TAIL", "deliver tool"])
        assert.ok(text.includes(mark), text)
    }
  }),
)
it.effect("stopping mid-delivery saves exactly the reader's prefix", () =>
  Effect.gen(function* () {
    const { signal, send } = makeSignal()
    const s = makeSession({
      agents: () => agents,
      card,
      rows: () => ({}),
      model: () =>
        fake(() => ({ text: "", delay: 1, toolCalls: [{ name: "deliver", input: { text: "Rain.".repeat(40) } }] })),
    })
    const root = yield* outcome(s.perform({ kind: "greet", greeting: 0 }))
    let shown = ""
    let recorded: unknown
    yield* Stream.runForEach(s.perform({ kind: "advance", parent: root.id, input: { text: "Look." } }, signal), (e) =>
      Effect.sync(() => {
        if (e.kind === "call" && e.phase === "narrate") {
          assert.equal(e.deliver, undefined)
          assert.equal(e.execution, "agent")
          recorded = e.out
        }
        if (e.kind === "delta" && e.part.type === "text-delta") {
          shown += e.part.text
          send({ kind: "stop" })
        }
      }),
    )
    const t = s.log.nodes.get(s.log.head!)!
    assert.equal(t.proseStatus, "stopped")
    assert.ok(shown.length > 0 && shown.length < 200)
    assert.equal(prose(t), shown)
    assert.equal((recorded as { deliveredText: string }).deliveredText, shown)
    assert.equal((recorded as { status: string }).status, "stopped")
  }),
)

it.effect("a literary probe sees this turn's offer without opening another layer", () =>
  Effect.gen(function* () {
    let result = ""
    let step = 0
    const s = makeSession({
      agents: () => agents,
      card: {
        ...card,
        lore: [
          { id: "door", title: "Door", layers: ["BASE", "OPEN", "SECRET"], unlock: { all: [] }, offer: { all: [] } },
        ],
      },
      rows: () => ({}),
      model: () =>
        fake((o) => {
          if (!step++) return { text: "", toolCalls: [{ name: "lore_read", input: { ids: ["card:door"] } }] }
          result = JSON.stringify(o.prompt.at(-1))
          return { text: "", toolCalls: [{ name: "deliver", input: { text: "Through the door." } }] }
        }),
    })
    const root = yield* outcome(s.perform({ kind: "greet", greeting: 0 }))
    const t = yield* outcome(s.perform({ kind: "advance", parent: root.id, input: { text: "Look." } }))
    assert.deepEqual(
      t.read.map((d) => d.layer),
      [1, 2],
    )
    assert.match(result, /OPEN/)
    assert.doesNotMatch(result, /SECRET/)
  }),
)
