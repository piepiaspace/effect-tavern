import assert from "node:assert/strict"
import { fake, fakeDecision, fakeText } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { readStage } from "../support/script.ts"
import { prose } from "../src/journal.ts"
import { makeSession, outcome, type Phase, type Turn } from "../src/session.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import { chat } from "./cards/index.ts"

const recent = [
  "The dusk glinted like steel.",
  "Sunlight shone like polished nickel.",
  "Brassy light illuminated the door.",
]
const clean =
  "Mira counted the crates against the manifest before asking the first passenger for his ticket. The clerk had entered the date twice and left a whole row blank. She put her finger on the empty line and waited for him to find the missing name."
const repeat = "The moon flashed like copper."
const motif = "Light compared with bright metal."

test("only a confirmed motif paragraph reaches the writer", async () => {
  const phases: Phase[] = []
  const probes: string[][] = []
  let answer = ""
  let connected = true
  let echo = true
  const pack = createStarterPack()
  const decision = fakeDecision(({ state, questions }) => {
    assert.ok(typeof state === "string")
    probes.push(Object.keys(questions))
    return Object.fromEntries(
      Object.entries(questions).map(([id, q]) => {
        assert.ok(q.instructions?.includes(motif))
        return [id, { type: "boolean", probability: state.includes(repeat) && id === "j0_p1" ? 0.99 : 0.02 }]
      }),
    )
  })
  const model = fake((o) => {
    const doc = readStage(o)
    const prompt = o.prompt.map(fakeText).join("\n")
    phases.push(doc.phase)
    if (doc.phase === "direct") {
      assert.deepEqual(Object.keys(doc.schemas ?? {}), ["motifs"])
      for (const text of recent) assert.ok(prompt.includes(text))
      assert.doesNotMatch(prompt, /private note|<state>|<standing_context>/)
      return { text: JSON.stringify({ motifs: [motif] }) }
    }
    if (doc.phase === "polish") {
      assert.deepEqual(doc.targets, [["hit-1", repeat]])
      assert.deepEqual(Object.keys(doc.schemas ?? {}), ["hit-1"])
      assert.ok(prompt.includes(`<recent_motifs>\n${motif}\n</recent_motifs>`))
      return { text: JSON.stringify({ "hit-1": "Moonlight reached the water." }) }
    }
    if (doc.phase === "narrate" && echo) {
      // Active parent motifs are projected into Zone 4 (<avoid_motifs>) when echo suppression is enabled
      if (prompt.includes(motif)) assert.ok(prompt.includes("<avoid_motifs>"))
    } else {
      assert.ok(!prompt.includes(motif))
    }
    return { text: answer }
  })
  const s = makeSession({
    card: { ...chat, state: undefined, theaters: [] },
    rows: () => ({ pack: { ...pack, theaters: [], lexicon: [], polish: { echo } } }),
    decision: () => (connected ? decision : undefined),
    model: () => model,
  })
  const act = (parent: Turn["parent"], text: string) => {
    answer = text
    return Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: parent, input: { text: "continue", note: "private note" } })),
    )
  }
  const first = await act(null, recent[0])
  const second = await act(first.id, recent[1])
  assert.equal(
    s.prepareMotifs(second.id, () => true),
    undefined,
  )
  const third = await act(second.id, recent[2])
  await Effect.runPromise(Stream.runDrain(s.prepareMotifs(third.id, () => true)!))
  assert.deepEqual(phases.splice(0), ["narrate", "narrate", "narrate", "direct"])
  assert.deepEqual(s.log.nodes.get(third.id)?.motifs, [motif])

  const short = await act(third.id, repeat)
  assert.equal(prose(short), repeat)
  assert.deepEqual(phases.splice(0), ["narrate"])
  assert.deepEqual(probes, [])

  const quiet = await act(third.id, clean)
  assert.deepEqual(phases.splice(0), ["narrate"])
  assert.deepEqual(probes.splice(0), [["j0_p0"]])
  assert.equal(quiet.stages?.polish, undefined)

  const raw = `${clean}\n\n${repeat}\n\n「The silver moon.」`
  const edited = await act(third.id, raw)
  assert.deepEqual(phases.splice(0), ["narrate", "polish"])
  assert.deepEqual(probes.splice(0), [["j0_p0", "j0_p1", "j0_p2"]])
  assert.equal(prose(edited), raw.replace(repeat, "Moonlight reached the water."))

  for (const disabled of ["decision", "echo"]) {
    connected = disabled !== "decision"
    echo = disabled !== "echo"
    const child = await act(third.id, raw)
    assert.equal(
      s.prepareMotifs(child.id, () => true),
      undefined,
    )
    assert.deepEqual(phases.splice(0), ["narrate"], disabled)
    assert.deepEqual(probes, [], disabled)
    assert.equal(prose(child), raw)
  }
})

test("a writing pack without Decision prepares motifs only after another polish rule fires", async () => {
  const pack = createStarterPack()
  const phases: Phase[] = []
  let answer = ""
  const s = makeSession({
    card: { ...chat, state: undefined, theaters: [] },
    rows: () => ({ pack: { ...pack, theaters: [] } }),
    model: () =>
      fake((call) => {
        const doc = readStage(call)
        phases.push(doc.phase)
        if (doc.phase === "direct") return { text: JSON.stringify({ motifs: [motif] }) }
        if (doc.phase === "narrate") return { text: answer }
        assert.equal(doc.phase, "polish")
        return { text: JSON.stringify({ "hit-1": "他走上甲板。" }) }
      }),
  })
  let parent: Turn["parent"] = null
  for (const text of [...recent, clean]) {
    answer = text
    const turn: Turn = await Effect.runPromise(
      outcome(s.perform({ kind: "advance", parent: parent, input: { text: "continue" } })),
    )
    parent = turn.id
    assert.equal(
      s.prepareMotifs(turn.id, () => true),
      undefined,
    )
  }
  assert.deepEqual(phases.splice(0), ["narrate", "narrate", "narrate", "narrate"])
  answer = clean + "\n他深吸了一口气。"
  const hit = await Effect.runPromise(outcome(s.perform({ kind: "advance", parent: parent, input: { text: "go on" } })))
  await Effect.runPromise(Stream.runDrain(s.prepareMotifs(hit.id, () => true)!))
  assert.deepEqual(phases, ["narrate", "polish", "direct"])
  assert.deepEqual(s.log.nodes.get(hit.id)?.motifs, [motif])
})
