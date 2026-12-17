// Three apps outside any story use the capabilities alone (test/consumers/): no Session, Story or SQLite.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { runInNewContext } from "node:vm"
import { chat } from "./cards/index.ts"
import { documentFor } from "./consumers/prompt-compiler.ts"
import { keepNotes, reopen } from "./consumers/memory.ts"

test("polish runs in a browser bundle from plain Promise code, over prose the app wrote", async () => {
  const built = await Bun.build({
    entrypoints: [new URL("./consumers/polish-browser.ts", import.meta.url).pathname],
    target: "browser",
    format: "iife",
  })
  assert.ok(built.success, built.logs.map((log) => log.message).join("\n"))
  const code = await built.outputs[0].text()
  // no platform module is bundled (Bun marks a polyfilled one `// node:path`) or loaded, and no code sandbox
  assert.ok(!/^\s*\/\/ (?:node|bun):/m.test(code), "a node: or bun: module is bundled")
  assert.ok(
    !/(?:\brequire\s*\(|\bimport\s*\(|\bfrom)\s*["'](?:node|bun):/.test(code),
    "a node: or bun: module is loaded",
  )
  assert.ok(!/quickjs|\.wasm\b/i.test(code), "the code sandbox is bundled")
  // a browser's own platform, and nothing of Node's or Bun's
  const browser = runInNewContext(`${code}; consumer`, {
    console,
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
  const prose = `${"雨".repeat(240)}。他的指节攥得发白。`
  const out = await browser.polish(prose, "他握紧了拳。")
  assert.equal(out.changed, true)
  assert.equal(out.prose, `${"雨".repeat(240)}。他握紧了拳。`)
  assert.equal(out.rawProse, prose)
  assert.equal(out.callsMade, 1)
  // nothing to mend: the prose comes back as it was, with no call
  const clean = await browser.polish(`${"雨".repeat(240)}。`, "")
  assert.deepEqual(JSON.parse(JSON.stringify(clean)), { prose: `${"雨".repeat(240)}。`, changed: false, callsMade: 0 })
})

test("the prompt compiler alone compiles a card's narrate document over an app's history", async () => {
  const card = { ...chat, fiction: [{ id: "log", role: "system" as const, text: "The lighthouse keeper's log." }] }
  const doc = await documentFor(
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

test("an app's memory: consolidated notes are written to the store and read back, across a save", async () => {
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
  const { store, kept, anchor } = await keepNotes(history, note)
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
