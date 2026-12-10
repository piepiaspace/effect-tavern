import assert from "node:assert/strict"
import { fake, fakeText } from "@effect-tavern/provider"
import { Effect, Stream } from "effect"
import { test } from "vite-plus/test"
import { defaultAnswer, readStage } from "../support/script.ts"
import { prose } from "../src/journal.ts"
import { makeSession, outcome, type Phase, type Turn } from "../src/session.ts"
import { chat } from "./cards/index.ts"

test("a directorless story reviews published prose and edits only a sentence that repeats its motif", async () => {
  const motif = "Light compared with bright metal."
  const repeated = "The moon flashed like copper."
  const raw = `Mira opened the gate. ${repeated}\n\n「The silver moon.」`
  const phases: Phase[] = []
  const reviews: string[] = []
  const polishes: string[] = []
  const settings: string[][] = []
  let answer = ""
  const model = fake((o) => {
    const doc = readStage(o)
    phases.push(doc.phase)
    const prompt = o.prompt.map(fakeText).join("\n")
    if (doc.phase === "direct") {
      reviews.push(prompt)
      settings.push(Object.keys(doc.schemas ?? {}))
      return { text: JSON.stringify({ motifs: [motif] }) }
    }
    if (doc.phase === "narrate") {
      assert.ok(!prompt.includes(motif))
      return { text: answer }
    }
    if (doc.phase === "polish") {
      polishes.push(prompt)
      const replacement = prompt.includes(repeated) ? { "candidate-2": "Moonlight reached the water." } : {}
      return { text: JSON.stringify(replacement) }
    }
    return defaultAnswer(doc)
  })
  const s = makeSession({
    card: { ...chat, director: false, products: [], guard: [], lexicon: [] },
    rows: () => ({}),
    model: () => model,
  })
  const act = async (parent: Turn["parent"], text: string) => {
    answer = text
    return Effect.runPromise(outcome(s.act(parent, { text: "private player instruction", note: "private note" })))
  }
  const a = await act(null, "The dusk glinted like steel.")
  const b = await act(a.id, "Sunlight shone like polished nickel.")
  assert.equal(
    s.prepareNotebook(b.id, () => true),
    undefined,
  )
  const c = await act(b.id, "Brassy light crept under the door.")
  await Effect.runPromise(Stream.runDrain(s.prepareNotebook(c.id, () => true)!))
  assert.deepEqual(phases, ["narrate", "narrate", "narrate", "direct"])
  assert.deepEqual(settings, [["motifs"]])
  assert.match(reviews[0], /steel[\s\S]*nickel[\s\S]*Brassy/)
  assert.doesNotMatch(reviews[0], /private player instruction|private note|<state>|<standing_context>|<notebook>/)
  assert.deepEqual(s.log.nodes.get(c.id)?.motifs, [motif])
  assert.equal(s.detail(c.id).notebook, undefined)
  phases.length = 0
  const edited = await act(c.id, raw)
  assert.deepEqual(phases, ["narrate", "polish"])
  assert.equal(edited.rawProse, raw)
  assert.equal(prose(edited), "Mira opened the gate. Moonlight reached the water.\n\n「The silver moon.」")
  assert.match(polishes[0], /<target id="candidate-2"[^>]*>The moon flashed like copper\.<\/target>/)
  assert.doesNotMatch(polishes[0], /<target[^>]*>[^<]*silver moon/)
  assert.ok(polishes[0].includes(motif))
  phases.length = 0
  const quiet = await act(c.id, "Mira waited by the gate.")
  assert.deepEqual(phases, ["narrate", "polish"])
  assert.equal(prose(quiet), "Mira waited by the gate.")
  assert.equal(quiet.rawProse, undefined)
  assert.equal(quiet.stages?.polish, undefined)
  phases.length = 0
  const speech = await act(c.id, "「The silver moon.」")
  assert.deepEqual(phases, ["narrate"])
  assert.equal(prose(speech), "「The silver moon.」")
})
