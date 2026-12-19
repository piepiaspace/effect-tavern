// The SDK's three levels, each as an outside app holds it (test/consumers/), importing `@effect-tavern/sdk/*` alone:
// a page's polish on its own model in a browser bundle; a prompt, a world and a memory composed with no session; a whole
// story run by commands over a store the app keeps.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { runInNewContext } from "node:vm"
import { LLMock } from "@copilotkit/aimock"
import { fake } from "@effect-tavern/provider"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { chat } from "../../runtime/test/cards/index.ts"
import { keepNotes, reopen } from "./consumers/memory.ts"
import { documentFor } from "./consumers/prompt-compiler.ts"
import { play, resume } from "./consumers/story.ts"
import { walk } from "./consumers/world.ts"
import { sandbox } from "./support.ts"

test("level 1: polish runs in a browser bundle from plain Promise code, on the page's own OpenAI-compatible model", async () => {
  const built = await Bun.build({
    entrypoints: [new URL("./consumers/polish-browser.ts", import.meta.url).pathname],
    target: "browser",
    format: "iife",
  })
  assert.ok(built.success, built.logs.map((log) => log.message).join("\n"))
  const code = await built.outputs[0].text()
  const mock = new LLMock({ port: 0 })
  await mock.start()
  try {
    // a browser's own platform, and nothing of Node's or Bun's
    const browser = runInNewContext(`${code}; consumer`, {
      console,
      fetch,
      queueMicrotask,
      performance,
      crypto,
      atob,
      btoa,
      Blob,
      Headers,
      Request,
      Response,
      ReadableStream,
      WritableStream,
      TransformStream,
      TextDecoderStream,
      TextEncoderStream,
      DOMException,
      Event,
      EventTarget,
      TextEncoder,
      TextDecoder,
      structuredClone,
      AbortController,
      AbortSignal,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    }) as import("./consumers/polish-browser.ts").Consumer
    mock.on({ model: "gpt-5" }, { content: JSON.stringify({ "hit-1": "他握紧了拳。" }) })
    const prose = `${"雨".repeat(240)}。他的指节攥得发白。`
    const out = await browser.polish(prose, ["雾从河上来。"], mock.url)
    assert.equal(out.changed, true)
    assert.equal(out.prose, `${"雨".repeat(240)}。他握紧了拳。`)
    assert.equal(out.rawProse, prose)
    assert.equal(out.callsMade, 1)
    // nothing the pack names: the prose comes back as it was, with no call
    const clean = await browser.polish(`${"雨".repeat(240)}。`, [], mock.url)
    assert.deepEqual(JSON.parse(JSON.stringify(clean)), {
      prose: `${"雨".repeat(240)}。`,
      changed: false,
      callsMade: 0,
    })
  } finally {
    await mock.stop()
  }
})

test("level 2: the prompt compiler alone compiles a card's narrate document over an app's history", () => {
  const card = { ...chat, fiction: [{ id: "log", role: "system" as const, text: "The lighthouse keeper's log." }] }
  const doc = documentFor(
    card,
    [
      { role: "user", text: "Knock." },
      { role: "assistant", text: "The door opens." },
    ],
    "Step inside.",
  )
  const texts = doc.messages.map((m) => JSON.stringify(m.content))
  assert.ok(texts.some((t) => t.includes("The lighthouse keeper's log.")))
  assert.ok(texts.some((t) => t.includes("The door opens.")))
  assert.ok(texts.at(-1)!.includes("Step inside."))
  assert.equal(doc.traces.length, doc.messages.length)
  // a lone call: no cache is written
  assert.equal(doc.cache, "off")
})

test("level 2: a world compiled once steps through its code and settles its storybook, with no story", async () => {
  const { state, knots, told, derived } = await walk(
    {
      state: {
        schema: { type: "object", properties: { steps: { type: "integer" } }, required: ["steps"] },
        initial: { steps: 0 },
      },
      logic: `
        export function act(state) {
          const steps = state.steps + 1
          return { state: { steps }, narrative: steps === 2 ? "The bridge ends." : "Fog." }
        }
        export function derive(state) { return { left: 2 - state.steps } }
      `,
      storybook: {
        knots: [
          {
            id: "road",
            kind: "start",
            title: "The road",
            brief: "Walking.",
            diverts: [{ to: "bridge", when: { path: "state.steps", op: "gte", value: 2 } }],
          },
          { id: "bridge", kind: "end", title: "The bridge", brief: "Its end." },
        ],
      },
      sandbox,
    },
    2,
  )
  assert.deepEqual([state, knots, told, derived], [{ steps: 2 }, ["bridge"], ["Fog.", "The bridge ends."], { left: 0 }])
})

test("level 2: an app's memory: consolidated notes are written to the store and read back, across a save", async () => {
  const history = [
    { id: 1, input: "Who keeps the light?", prose: "Ana keeps the light, and has for thirty winters." },
    { id: 2, input: "And the boat?", prose: "The boat is hers too, tarred black." },
  ]
  const note = {
    key: "people/ana",
    summary: "Ana, the keeper",
    body: "Keeps the light thirty winters; owns the black boat.",
    turnRefs: [1, 2],
  }
  const { store, kept, anchor } = await keepNotes(
    history,
    fake(() => ({ text: JSON.stringify({ notes: [note] }) })),
  )
  assert.equal(kept.anchor, anchor)
  assert.deepEqual(kept.refused, [])
  const read = (s: typeof store) => {
    const notes = [...s.readNotes(anchor as never).values()]
    const bodies = s.readNoteBodies(notes.map((n) => n.bodyHash))
    return notes.map((n) => ({
      key: n.key,
      summary: n.summary,
      body: bodies.get(n.bodyHash),
      turnRefs: [...n.turnRefs],
    }))
  }
  assert.deepEqual(read(store), [note])
  // the branch now reads as kept: nothing new to consolidate until the history goes on
  assert.ok(store.readBranch(anchor as never).at(-1)!.dreamt)
  const again = reopen(JSON.parse(JSON.stringify(store.toJSON())))
  assert.deepEqual(read(again), [note])
  again.append({ id: 3, input: "Is she here?", prose: "Ana is out on the water." })
  assert.equal(again.readBranch(3 as never).length, 3)
  assert.deepEqual(read(again), [note])
})

test("level 3: a story runs by commands over the app's own store, and goes on after a save", async () => {
  const story = { card: chat, model: fake((call) => defaultAnswer(readStage(call), { options: [] })) }
  const { runs, timeline, saved } = await play(story, ["Knock."])
  for (const run of runs) {
    assert.equal(run[0].kind, "run")
    assert.ok(!run.some((e) => e.kind === "error"), JSON.stringify(run.filter((e) => e.kind === "error")))
  }
  const landed = runs[1].flatMap((e) => (e.kind === "change" && e.node ? [e.node] : []))
  assert.ok(landed.length > 0)
  assert.equal(timeline.nodes.length, 2)
  // where the story stands, as the server's GET /nodes says it: a command's expectedRevision, and the story before it
  assert.deepEqual([typeof timeline.revision, typeof timeline.empty], ["string", "object"])
  // a second command while none runs, on a store opened again from its JSON: the story goes on from where it was
  const after = await resume(story, saved, "Step inside.")
  assert.ok(!after.run.some((e) => e.kind === "error"))
  assert.equal(after.timeline.nodes.length, 3)
  assert.equal(after.timeline.head, after.timeline.nodes.at(-1)!.id)
})
