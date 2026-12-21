import { lookup } from "@effect-tavern/sdk/context"
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { narrate, narrateStream } from "@effect-tavern/sdk/narrate"
import { compileNarratePrompt } from "@effect-tavern/sdk/prompt"
import { polish } from "@effect-tavern/sdk/polish"
import { theater } from "@effect-tavern/sdk/record"
import { chat } from "../../runtime/test/cards/index.ts"

const names = (o: FakeCall) => o.tools?.flatMap((t) => (t.type === "function" ? [t.name] : [])) ?? []
const call = (name: string, input: Record<string, unknown>): FakeReply => ({ text: "", toolCalls: [{ name, input }] })
const scene = { card: chat, input: { text: "Cross the bridge." }, execution: "agent" as const }
test("only deliver reaches the reader, with the card's line intact and absent history and notes omitted", async () => {
  const compiled = compileNarratePrompt({ ...scene, wire: { format: "anthropic" } })
  assert.match(JSON.stringify(compiled.messages), /cacheControl/)
  const contract = compiled.messages.find((m) => JSON.stringify(m).includes("deliver tool"))
  assert.ok(contract && typeof contract.content === "string")
  const lead = contract.content
  let steps = 0
  const model = fake((o) => {
    const tools = names(o)
    assert.ok(tools.includes("deliver"))
    assert.ok(o.prompt.map(fakeText).join(" ").includes(lead))
    assert.ok(!tools.some((k) => /^(history_|notes_|code_run)/.test(k)))
    assert.match(o.prompt.map(fakeText).join(" "), /Cross the bridge/)
    if (!steps++) return { ...call("lore_catalog", {}), text: "Let me check the map." }
    return call("deliver", { text: "Across the water." })
  })
  let prose = ""
  for await (const frame of narrateStream({ ...scene, model })) {
    if (frame.kind === "delta" && frame.part.type === "text-delta") prose += frame.part.text
    if (frame.kind === "output")
      assert.deepEqual(frame.output, {
        kind: "prose",
        parts: [{ type: "text", text: "Across the water." }],
        proseStatus: "generated",
      })
  }
  assert.equal(prose, "Across the water.")
  assert.equal(steps, 2)
})
test("a cut deliver keeps its decoded prefix", async () => {
  const out = await narrate({
    ...scene,
    model: fake(() => ({
      text: "",
      cut: true,
      toolCalls: [{ name: "deliver", input: {}, unclosed: true, rawInput: '{"text":"Halfway' }],
    })),
  })
  assert.deepEqual(out, { kind: "prose", parts: [{ type: "text", text: "Halfway" }], proseStatus: "truncated" })
})
test("polish checks candidates and splices only assigned targets", async () => {
  let steps = 0
  const out = await polish({
    execution: "agent",
    prose: "渡口已经收了跳板。他的指节攥得发白。",
    minLength: 0,
    lexicon: [{ id: "hand", pattern: "指节.{0,18}?白" }],
    model: fake((o) => {
      assert.match(o.prompt.map(fakeText).join(" "), /Call commit/)
      assert.doesNotMatch(o.prompt.map(fakeText).join(" "), /plain text alone/)
      assert.ok(names(o).includes("polish_scan"))
      steps++
      if (steps === 1) return call("polish_scan", { text: "他攥住了缰绳。" })
      return call("commit", { [steps === 2 ? "hit-9" : "hit-1"]: "他攥住了缰绳。" })
    }),
  })
  assert.equal(out.prose, "渡口已经收了跳板。他攥住了缰绳。")
  assert.equal(steps, 3)
})
test("theater can read the supplied branch and repair an invalid product", async () => {
  let steps = 0
  const out = await theater({
    execution: "agent",
    theater: { id: "letter", text: "Write to him." },
    mode: "demand",
    context: {},
    scene: { kind: "prose", prose: "The ferry has left." },
    turns: [{ id: 1, prose: "A blue boat." }],
    model: fake((o) => {
      assert.match(o.prompt.map(fakeText).join(" "), /Call commit/)
      assert.ok(names(o).includes("history_read"))
      assert.ok(!names(o).includes("notes_read"))
      if (!steps++) return call("history_read", { nodeIds: [1] })
      assert.match(o.prompt.map((m) => JSON.stringify(m)).join(""), /blue boat/)
      return call("commit", { letter: steps === 2 ? 42 : "I missed the boat." })
    }),
  })
  assert.deepEqual(out, { letter: "I missed the boat." })
  assert.equal(steps, 3)
})

test("standalone narration sees the layers lookup disclosed now or in the supplied history", async () => {
  const card = {
    ...chat,
    lore: [{ id: "door", title: "Door", layers: ["BASE", "OPEN", "SECRET"], unlock: { all: [] }, offer: { all: [] } }],
  }
  const { deliveries, disclosures } = await lookup({
    card,
    input: scene.input,
    model: fake(() => ({ text: '{"deliver":[]}' })),
  })
  for (const [snapshot, expected, hidden] of [
    [{}, /BASE/, /OPEN/],
    [{ context: { lore: { door: { floor: 0 } } } }, /unavailable_resource/, /BASE/],
    [{ told: deliveries }, /OPEN/, /SECRET/],
    [{ disclosures }, /OPEN/, /SECRET/],
    [{ turns: [{ id: 1, prose: "Outside.", disclosures }] }, /OPEN/, /SECRET/],
  ] as const) {
    let step = 0
    let result = ""
    await narrate({
      ...scene,
      card,
      ...snapshot,
      model: fake((o) => {
        if (!step++) return call("lore_read", { ids: ["card:door"] })
        result = JSON.stringify(o.prompt.at(-1))
        return call("deliver", { text: "Through the door." })
      }),
    })
    assert.match(result, expected)
    assert.doesNotMatch(result, hidden)
  }
})
