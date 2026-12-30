// The SDK's three levels, each as an outside app holds it (test/consumers/), importing `@effect-tavern/sdk/*` alone:
// a page's polish on its own model in a browser bundle; a prompt, a world and a memory composed with no session; a whole
// story run by commands over a store the app keeps (with or without a model).
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { runInNewContext } from "node:vm"
import { LLMock } from "@copilotkit/aimock"
import { Effect, Stream } from "effect"
import { CapabilityError, TavernError, type ModelSpec } from "@effect-tavern/sdk"
import { narrate, narrateStream } from "@effect-tavern/sdk/narrate"
import { narrate as narrateEffect, narrateStream as narrateStreamEffect } from "@effect-tavern/sdk/narrate/effect"
import { polish } from "@effect-tavern/sdk/polish"
import { polish as polishEffect } from "@effect-tavern/sdk/polish/effect"
import { createContextEngine, inMemoryContextPort } from "@effect-tavern/sdk/context"
import { mountFrontendHost, projectFrontendSnapshot, RpcRefused, type FrontendFrame } from "@effect-tavern/sdk/frontend"
import { compileNarratePrompt } from "@effect-tavern/sdk/prompt"
import { createWorld } from "@effect-tavern/sdk/world"
import {
  createStorySession,
  createStoryStore,
  type CardInput,
  type LocalStory,
  type SessionCommand,
  type StoryEvent,
  type StorySession,
} from "@effect-tavern/sdk/story"
import { createStorySession as createStorySessionEffect } from "@effect-tavern/sdk/story/effect"
import { documentFor as librarianDocument, pick, pickEffect, suggest } from "./consumers/agent.ts"
import { keepNotes, reopen } from "./consumers/memory.ts"
import { documentFor } from "./consumers/prompt-compiler.ts"
import { play, resume } from "./consumers/story.ts"
import { walk } from "./consumers/world.ts"
import { refusal, sandbox } from "./support.ts"

const lighthouseCard = {
  id: "lighthouse",
  title: "The Lighthouse",
  fiction: [{ id: "log", role: "system" as const, text: "The lighthouse keeper's log." }],
  greetings: [{ text: "The lantern turns above the surf." }],
  views: [{ id: "counter", residency: "turn", html: "<div></div>" }],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { visits: { type: "integer" } }, required: ["visits"] },
    initial: { visits: 0 },
  },
} satisfies CardInput

interface CapturedRequest {
  readonly stream?: boolean
  readonly tools?: readonly { readonly function: { readonly name: string } }[]
  readonly messages: readonly { readonly role: string; readonly content: unknown }[]
}

/** An outside caller's local fetch-intercepted OpenAI-compatible model spec (zero internal provider/runtime imports). */
const localModel = (
  reply: (request: CapturedRequest) => string | { commit: object } | { call: string; input: object },
): { model: ModelSpec; requests: CapturedRequest[] } => {
  const requests: CapturedRequest[] = []
  const model: ModelSpec = {
    url: "https://example.invalid/v1",
    key: "offline",
    model: "demo",
    fetch: async (_url, init) => {
      const bodyText = typeof init?.body === "string" ? init.body : "{}"
      const request = JSON.parse(bodyText) as CapturedRequest
      requests.push(request)
      const output = reply(request)
      const message =
        typeof output === "string"
          ? { role: "assistant", content: output }
          : {
              role: "assistant",
              tool_calls: [
                {
                  ...(request.stream && { index: 0 }),
                  id: "call_" + requests.length,
                  type: "function",
                  function:
                    "commit" in output
                      ? { name: "commit", arguments: JSON.stringify(output.commit) }
                      : { name: output.call, arguments: JSON.stringify(output.input) },
                },
              ],
            }
      const choice = { index: 0, finish_reason: typeof output === "string" ? "stop" : "tool_calls" }
      if (!request.stream) {
        return Response.json({
          id: "a",
          model: "demo",
          created: 1,
          object: "chat.completion",
          choices: [{ ...choice, message }],
        })
      }
      const chunk = {
        id: "b",
        model: "demo",
        created: 2,
        object: "chat.completion.chunk",
        choices: [{ ...choice, delta: message }],
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  }
  return { model, requests }
}

const collectEvents = async (session: StorySession, command: Parameters<StorySession["execute"]>[0]) => {
  const out: StoryEvent[] = []
  for await (const e of session.execute(command)) out.push(e)
  return out
}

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

test("level 1: polish respects the default 200-char floor and rewrites short prose when minLength is lowered", async () => {
  const { model, requests } = localModel(() => JSON.stringify({ "hit-1": "他攥住了缰绳。" }))
  const lexicon = [{ id: "hand", pattern: "指节.{0,18}?白" }]
  const shortProse = "渡口已经收了跳板。他的指节攥得发白。"
  assert.ok(shortProse.length < 200)

  const skipped = await polish({ prose: shortProse, lexicon, model })
  assert.equal(skipped.callsMade, 0)
  assert.equal(skipped.changed, false)
  assert.equal(skipped.prose, shortProse)
  assert.equal(requests.length, 0)

  const revised = await polish({ prose: shortProse, lexicon, minLength: 0, model })
  assert.equal(revised.callsMade, 1)
  assert.equal(revised.changed, true)
  assert.equal(revised.prose, "渡口已经收了跳板。他攥住了缰绳。")
  assert.equal(revised.rawProse, shortProse)

  const viaEffect = await Effect.runPromise(polishEffect({ prose: shortProse, lexicon, minLength: 0, model }))
  assert.equal(viaEffect.callsMade, 1)
  assert.equal(viaEffect.changed, true)
  assert.equal(viaEffect.prose, "渡口已经收了跳板。他攥住了缰绳。")

  const bad = await refusal(polish({ prose: shortProse, lexicon, minLength: -1, model }))
  assert.ok(bad instanceof CapabilityError)
  assert.equal(bad.code, "rejected")

  // When the model returns the exact original target unchanged, changed is false and rawProse is omitted
  const { model: sameModel } = localModel(() => JSON.stringify({ "hit-1": "他的指节攥得发白。" }))
  const noop = await polish({ prose: shortProse, lexicon, minLength: 0, model: sameModel })
  assert.equal(noop.callsMade, 1)
  assert.equal(noop.changed, false)
  assert.equal(noop.rawProse, undefined)
})

test("level 2: the prompt compiler alone compiles a card's narrate document over an app's history", () => {
  const doc = documentFor(
    lighthouseCard,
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

test("level 2: an app's own role suggests in prose and picks in JSON with the app's tool, plain or as an Effect", async () => {
  const wish = "Something about rivers."
  assert.deepEqual(
    librarianDocument(wish).map((m) => m.role),
    ["system", "user"],
  )
  const { model } = localModel(() => "The Long River.")
  let text = ""
  for await (const piece of suggest(wish, model)) text += piece
  assert.equal(text, "The Long River.")

  const shelf = [
    { id: "b1", title: "The Long River" },
    { id: "b2", title: "Hills" },
  ]
  const picking = () => {
    const steps = [{ commit: { id: "b9" } }, { call: "search", input: { word: "River" } }, { commit: { id: "b1" } }]
    return localModel(() => steps.shift()!)
  }
  const first = picking()
  assert.deepEqual(await pick(wish, shelf, first.model), shelf[0])
  assert.match(JSON.stringify(first.requests[1].messages), /no such book/)
  assert.match(JSON.stringify(first.requests[2].messages), /The Long River/)
  const asked: string[] = []
  const search = (word: string) =>
    Effect.sync(() => {
      asked.push(word)
      return shelf
    })
  const steps = [{ call: "search", input: { word: "River" } }, { commit: { id: "b2" } }]
  const second = localModel(() => steps.shift()!)
  assert.deepEqual(await Effect.runPromise(pickEffect(wish, search, second.model)), { id: "b2" })
  assert.deepEqual(asked, ["River"])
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
  const { model } = localModel(() => JSON.stringify({ notes: [note] }))
  const { store, kept, anchor } = await keepNotes(history, model)
  assert.equal(kept.anchor, anchor)
  assert.deepEqual(kept.refused, [])
  const read = (s: typeof store) => {
    const notes = [...s.readNotes(anchor).values()]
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
  assert.ok(store.readBranch(anchor).at(-1)!.dreamt)
  const again = reopen(store.toJSON())
  assert.deepEqual(read(again), [note])
  again.append({ id: 3, input: "Is she here?", prose: "Ana is out on the water." })
  assert.equal(again.readBranch(3).length, 3)
  assert.deepEqual(read(again), [note])
})

test("level 3: a story runs by commands over the app's own store, and goes on after a save", async () => {
  let visits = 0
  const { model } = localModel((req) =>
    req.tools?.some((t) => t.function.name === "commit")
      ? { commit: { state: { visits: ++visits }, events: [] } }
      : "The keeper lifts the lamp.",
  )
  const story = {
    card: lighthouseCard,
    rows: {
      pack: { id: "plain-pack", name: "Plain Pack" },
      local: { id: "local-1", name: "Local", card: "lighthouse" },
      persona: { name: "Visitor", text: "A wet coat." },
    },
    model,
  }
  const { runs, timeline, saved } = await play(story, ["Knock."])
  for (const run of runs) {
    assert.equal(run[0].kind, "run")
    assert.ok(!run.some((e) => e.kind === "error"), JSON.stringify(run.filter((e) => e.kind === "error")))
  }
  const landed = runs[1].flatMap((e) => (e.kind === "change" && e.node ? [e.node] : []))
  assert.ok(landed.length > 0)
  assert.equal(timeline.nodes.length, 2)
  assert.equal(timeline.nodes[1].plan?.record, "agent")
  assert.equal(timeline.nodes[1].stages?.record?.status, "committed", JSON.stringify(timeline.nodes[1].stages))
  assert.deepEqual(timeline.nodes[1].state, { visits: 1 })
  // where the story stands, as the server's GET /nodes says it: a command's expectedRevision, and the story before it
  assert.deepEqual([typeof timeline.revision, typeof timeline.empty], ["string", "object"])
  // a second command while none runs, on a store opened again from its JSON: the story goes on from where it was
  const after = await resume(story, saved, "Step inside.")
  assert.ok(!after.run.some((e) => e.kind === "error"))
  assert.equal(after.timeline.nodes.length, 3)
  assert.equal(after.timeline.head, after.timeline.nodes.at(-1)!.id)
  assert.deepEqual(
    after.timeline.nodes.map((n) => n.state),
    [{ visits: 0 }, { visits: 1 }, { visits: 2 }],
  )
  assert.equal(visits, 2)
})

test("level 3: boolean stage overrides enable Record on a model without tools and persist its actual protocol", async () => {
  const { model, requests } = localModel(() => JSON.stringify({ state: { visits: 1 } }))
  const store = createStoryStore()
  const session = await createStorySession({
    card: { ...lighthouseCard, pipeline: { record: false } },
    model: { ...model, capabilities: { tools: false } },
    store,
  })
  try {
    const command = { kind: "advance", prose: "The keeper lifts the lamp." } as const
    await collectEvents(session, command)
    await collectEvents(session, { ...command, stages: { record: true } })
    const { nodes } = await session.timeline()
    assert.deepEqual(
      nodes.map((n) => n.plan?.record),
      ["off", "direct"],
    )
    assert.deepEqual(
      nodes.map((n) => n.state),
      [{ visits: 0 }, { visits: 1 }],
    )
    assert.equal(requests.length, 1)
    assert.equal(store.toJSON().log.nodes[1].commandStages?.record, true)
  } finally {
    await session.close()
  }
})

test("level 3: story and card policies reject legacy modes and external MCP mounts", async () => {
  const rejected = (e: unknown) => e instanceof TavernError && e.code === "rejected"
  for (const raw of [{ record: "agent" }, { record: "direct" }, { externalMcp: [] }]) {
    const policy = raw as unknown as LocalStory["policy"]
    await assert.rejects(createStorySession({ card: lighthouseCard, policy }), rejected)
    await assert.rejects(createStorySession({ card: { ...lighthouseCard, pipeline: policy } }), rejected)
  }
})

test("level 3: commands reject legacy stage modes before the story changes", async () => {
  const session = await createStorySession({ card: lighthouseCard })
  try {
    for (const record of ["agent", "direct"]) {
      const command = { kind: "advance", prose: "A knock.", stages: { record } } as unknown as SessionCommand
      const last = (await collectEvents(session, command)).at(-1)
      assert.equal(last?.kind, "error")
      assert.equal(last.code, "invalid-request")
    }
    assert.deepEqual((await session.timeline()).nodes, [])
  } finally {
    await session.close()
  }
})

const roadCard = {
  id: "road",
  title: "驿路",
  greetings: [{ text: "驿站外下过雨。" }],
  lore: [],
  guard: [],
  fiction: [{ id: "road", role: "system" as const, text: "你是守渡人。你在找一个丢了信的驿卒。" }],
  pipeline: { lookup: false, polish: false, record: false, theater: false, offstage: false },
  state: {
    schema: {
      type: "object",
      required: ["mile", "notes"],
      properties: {
        mile: { type: "integer", "x-authority": "logic" },
        notes: { type: "integer" },
      },
    },
    initial: { mile: 0, notes: 0 },
  },
  logic: `export function act(state, action) {
    if (action.type !== "walk") throw Error("unknown action")
    const mile = state.mile + 1
    const news = { 8: "在桥下拾到一封信。", 20: "守渡人认出了封泥。" }
    return { state: { ...state, mile }, events: ["walked"], ...(news[mile] ? { narrative: news[mile] } : {}) }
  }`,
  views: [{ id: "hud", residency: "turn" as const, html: "<div></div>" }],
} satisfies CardInput

test("level 3: a zero-model story runs pure steps, saves to JSON, and delivers <world_interlude> once reopened with a model", async () => {
  // Pure commands (greet, act, setField, supplied prose, checkout) need no model at all
  const scratch = await createStorySession({ card: roadCard, sandbox })
  try {
    const g = await collectEvents(scratch, { kind: "greet" })
    assert.ok(!g.some((e) => e.kind === "error"))
    const a = await collectEvents(scratch, { kind: "act", action: { type: "walk" } })
    assert.ok(!a.some((e) => e.kind === "error"))
    const f = await collectEvents(scratch, {
      kind: "setField",
      patches: [{ op: "replace", path: "/notes", value: 2 }],
    })
    assert.ok(!f.some((e) => e.kind === "error"))
    const supplied = await collectEvents(scratch, { kind: "advance", prose: "灯笼挑高了一寸。" })
    assert.ok(!supplied.some((e) => e.kind === "error"))
    const snap = await scratch.timeline()
    assert.equal(snap.nodes.length, 2)
    assert.deepEqual(snap.nodes[0].state, { mile: 1, notes: 2 })
    // Branch a sibling under node 0, then checkout back to the first sibling leaf
    const sibling = await collectEvents(scratch, {
      kind: "advance",
      parent: snap.nodes[0].id,
      prose: "她把竹竿靠在船头。",
    })
    assert.ok(!sibling.some((e) => e.kind === "error"))
    const back = await collectEvents(scratch, { kind: "checkout", node: snap.nodes[1].id })
    assert.ok(!back.some((e) => e.kind === "error"))
    assert.equal((await scratch.timeline()).head, snap.nodes[1].id)
  } finally {
    await scratch.close()
  }

  // 20 silent action turns with no model configured, saved via store.toJSON(), then reopened with a model
  const store = createStoryStore()
  const action = { type: "walk" }
  const first = await createStorySession({ card: roadCard, sandbox, store })
  try {
    const preview = await first.previewAct(action)
    assert.deepEqual(preview.state, { mile: 1, notes: 0 })
    assert.equal((await first.timeline()).nodes.length, 0)
    for (let i = 0; i < 20; i++) {
      const events = await collectEvents(first, { kind: "advance", action, stages: { narrate: false } })
      assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events))
    }
    const { nodes } = await first.timeline()
    assert.equal(nodes.length, 20)
    assert.ok(nodes.every((n) => n.proseStatus === "omitted"))
    assert.deepEqual(nodes.at(-1)!.state, { mile: 20, notes: 0 })
  } finally {
    await first.close()
  }

  const saved = JSON.parse(JSON.stringify(store.toJSON()))
  const { model, requests } = localModel(() => "她把那封信塞回我手里。")
  const reopened = await createStorySession({ card: roadCard, model, sandbox, store: createStoryStore(saved) })
  try {
    const events = await collectEvents(reopened, { kind: "advance", input: { text: "你见过写信的人吗？" } })
    assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events))
    const { nodes } = await reopened.timeline()
    assert.equal(requests.length, 1)
    assert.equal(nodes.length, 21)
    assert.equal(nodes.at(-1)!.proseStatus, "generated")
    const prompt = JSON.stringify(requests[0].messages)
    const expected = "<world_interlude>\n在桥下拾到一封信。\n守渡人认出了封泥。\n</world_interlude>"
    assert.equal(prompt.split("<world_interlude>").length, 2)
    assert.ok(prompt.includes(JSON.stringify(expected).slice(1, -1)))
  } finally {
    await reopened.close()
  }
})

test("level 3: missing model fails cleanly with no-model while preserving committed pre actions and supplied prose", async () => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => void unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    // (a) advance({ action, input }) with narrate enabled and no model: pre is committed and ready for retry
    const narrateCard = {
      ...roadCard,
      pipeline: { lookup: false, narrate: true, polish: false, record: false, theater: false, offstage: false },
    } satisfies CardInput
    const storeA = createStoryStore()
    const noModelA = await createStorySession({ card: narrateCard, sandbox, store: storeA })
    try {
      const events = await collectEvents(noModelA, {
        kind: "advance",
        action: { type: "walk" },
        input: { text: "有人吗？" },
      })
      const err = events.at(-1)!
      assert.equal(err.kind, "error")
      assert.equal(err.code, "no-model")
      assert.equal(err.phase, "narrate")
      const { nodes } = await noModelA.timeline()
      assert.equal(nodes.length, 1)
      assert.equal(nodes[0].proseStatus, "failed")
      // pre action state, events & source are persisted on the node and never lost
      assert.deepEqual(nodes[0].state, { mile: 1, notes: 0 })
      assert.deepEqual(nodes[0].events, ["walked"])
      assert.equal(storeA.toJSON().log.nodes[0].pre?.act?.type, "walk")
    } finally {
      await noModelA.close()
    }

    // Reopen with a model and retry narrate on that exact node: pre state stands and prose lands
    const { model } = localModel(() => "渡口没有人应声。")
    const retrySession = await createStorySession({
      card: narrateCard,
      model,
      sandbox,
      store: createStoryStore(JSON.parse(JSON.stringify(storeA.toJSON()))),
    })
    try {
      const retried = await collectEvents(retrySession, { kind: "runStage", stage: "narrate" })
      assert.ok(!retried.some((e) => e.kind === "error"), JSON.stringify(retried))
      const { nodes } = await retrySession.timeline()
      assert.equal(nodes.length, 1)
      assert.equal(nodes[0].proseStatus, "generated")
      assert.equal(nodes[0].prose, "渡口没有人应声。")
      assert.deepEqual(nodes[0].state, { mile: 1, notes: 0 })
      assert.deepEqual(nodes[0].events, ["walked"])
    } finally {
      await retrySession.close()
    }

    // (b) advance({ action, prose }) when post-stages (polish, record) and background tasks (motifs, dream) run with no model:
    // committed prose & pre remain intact, post-stage failures record no-model on the node, explicit runStage/dream
    // emit no-model error events, and background fire-and-forget tasks never crash or leak rejections
    const { pipeline: _omitPipeline, ...baseRoad } = roadCard
    const fullStagesCard = {
      ...baseRoad,
      lexicon: [{ id: "stone", pattern: "青石板" }],
      theaters: [{ id: "mood", on: false, text: "Scene mood." }],
    } satisfies CardInput
    const noModelB = await createStorySession({
      card: fullStagesCard,
      // a tiny recent transcript: every turn's window is cut, and nothing in the background depends on it
      budget: { ceiling: 40 },
      sandbox,
    })
    try {
      for (let i = 0; i < 3; i++) {
        const longProse = `第${i + 1}程，夜雨落在桥洞青石板上。${"雨声".repeat(120)}。`
        const events = await collectEvents(noModelB, {
          kind: "advance",
          action: { type: "walk" },
          prose: longProse,
          stages: { polish: true },
        })
        assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events))
      }
      // Explicit rerun of record updates node.stages.record with no-model; demand theater and dream emit no-model error
      const rerunEvents = await collectEvents(noModelB, { kind: "runStage", stage: "record" })
      const rerunChange = rerunEvents.findLast((e) => e.kind === "change" && e.node)
      assert.equal(rerunChange?.kind === "change" && rerunChange.node?.stages?.record?.code, "no-model")

      const demandEvents = await collectEvents(noModelB, { kind: "runStage", stage: "theater", product: "mood" })
      const demandErr = demandEvents.at(-1)!
      assert.equal(demandErr.kind, "error")
      assert.equal(demandErr.code, "no-model")

      const dreamEvents = await collectEvents(noModelB, { kind: "dream" })
      const dreamErr = dreamEvents.at(-1)!
      assert.equal(dreamErr.kind, "error")
      assert.equal(dreamErr.code, "no-model")

      // Yield microtasks so forked background fibers run their synchronous NoModel resolution before checking timeline
      await new Promise<void>((r) => queueMicrotask(r))
      const { nodes } = await noModelB.timeline()
      assert.equal(nodes.length, 3)
      assert.equal(nodes[2].proseStatus, "supplied")
      assert.ok(nodes[2].prose.startsWith("第3程，夜雨落在桥洞青石板上。"))
      assert.deepEqual(nodes[2].state, { mile: 3, notes: 0 })
      assert.equal(nodes[2].stages?.polish?.status, "failed")
      assert.equal(nodes[2].stages?.polish?.code, "no-model")
      assert.equal(nodes[2].stages?.record?.status, "failed")
      assert.equal(nodes[2].stages?.record?.code, "no-model")
    } finally {
      await noModelB.close()
    }

    // Background motifs trigger (3+ scenes with a polish rewrite, while "direct" slot has no model): settles cleanly
    const { model: polishOnly } = localModel(() => JSON.stringify({ "hit-1": "夜雨落在桥洞石阶上。" }))
    const partialModelSession = await createStorySession({
      card: { ...fullStagesCard, pipeline: { lookup: false, record: false, theater: false } },
      model: (slot) => (slot === "polish" ? polishOnly : undefined),
      sandbox,
    })
    try {
      for (let i = 0; i < 3; i++) {
        const longProse = `夜雨落在桥洞青石板上。${`雨声第${i + 1}阵`.repeat(60)}。`
        const events = await collectEvents(partialModelSession, {
          kind: "advance",
          prose: longProse,
          stages: { polish: true },
        })
        assert.ok(!events.some((e) => e.kind === "error"), JSON.stringify(events))
      }
      await new Promise<void>((r) => queueMicrotask(r))
      const { nodes } = await partialModelSession.timeline()
      assert.equal(nodes.length, 3)
      assert.equal(nodes[2].take, "polished")
    } finally {
      await partialModelSession.close()
    }
    assert.deepEqual(unhandled, [])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})

test("level 3: createStorySession validates CardInput and StoryRows at the boundary", async () => {
  // Excess or invalid card field rejected cleanly as TavernError
  await assert.rejects(
    createStorySession({
      card: { ...lighthouseCard, unknownTopLevelField: 123 } as unknown as CardInput,
    }),
    (e: unknown) => e instanceof TavernError && e.code === "rejected",
  )
  // Duplicate fiction asset IDs rejected by decodeCard
  await assert.rejects(
    createStorySession({
      card: {
        ...lighthouseCard,
        fiction: [
          { id: "dup", text: "One." },
          { id: "dup", text: "Two." },
        ],
      },
    }),
    (e: unknown) => e instanceof TavernError && e.code === "rejected",
  )
  // A recent transcript budget that is no count of tokens, or names anything but a ceiling, is refused
  for (const budget of [{ ceiling: 0 }, { ceiling: 1.5 }, { ceiling: Number.POSITIVE_INFINITY }, { context: 1_000 }])
    await assert.rejects(
      createStorySession({ card: lighthouseCard, budget }),
      (e: unknown) => e instanceof TavernError && e.code === "rejected",
      JSON.stringify(budget),
    )
  // Card with logic but no sandbox fails cleanly with sandbox-fault (both Promise and Effect faces)
  await assert.rejects(
    createStorySession({ card: roadCard }),
    (e: unknown) => e instanceof TavernError && e.code === "sandbox-fault",
  )
  const effectExit = await Effect.runPromiseExit(Effect.scoped(createStorySessionEffect({ card: roadCard })))
  assert.equal(effectExit._tag, "Failure")
})

test("documented SDK recipes: L2 retrieve+compile with card.logic and view host RpcRefused stale-revision ack", async () => {
  const { model } = localModel(() => JSON.stringify({}))
  const world = await createWorld({ state: roadCard.state, logic: roadCard.logic, sandbox })
  const step = world.act({ state: world.initial, action: { type: "walk" }, node: 1 })
  const turns = [
    { id: 1, input: "出发。", prose: "出了石门驿。", note: undefined },
    { id: 2, prose: "", told: ["桥洞积着昨夜的雨。"] },
    { id: 3, input: "继续赶路。", prose: "渡口风灯亮了。" },
  ]
  const port = inMemoryContextPort(turns)
  port.append({ id: 4, prose: "", told: ["守渡人挑高了灯笼。"], note: undefined })
  const allTurns = [...turns, { id: 4, prose: "", told: ["守渡人挑高了灯笼。"] }]
  const memory = createContextEngine({ port, model, sandbox })
  const found = await memory.retrieve(allTurns.at(-1)?.id ?? null, {
    card: roadCard,
    state: step.state,
    events: step.events,
    turnNarrative: step.narrative,
    input: { text: "在渡口扎营。" },
  })
  assert.notEqual(found.stages.lookup?.status, "failed")
  const prompt = compileNarratePrompt({
    card: roadCard,
    context: { state: step.state, derived: step.derived },
    turns: allTurns,
    interlude: step.narrative,
    told: found.deliveries,
    recalledNotes: found.recalledNotes,
    events: step.events,
    input: { text: "在渡口扎营。" },
    wire: { format: "anthropic" },
  })
  assert.equal(prompt.messages.filter((m) => !m.content).length, 0)
  const serialized = prompt.messages.map((m) => JSON.stringify(m.content))
  const idxTurn1 = serialized.findIndex((s) => s.includes("出了石门驿。"))
  const idxMidInterlude = serialized.findIndex((s) => s.includes("桥洞积着昨夜的雨。"))
  const idxTurn3 = serialized.findIndex((s) => s.includes("渡口风灯亮了。"))
  const idxTailInterlude = serialized.findIndex((s) => s.includes("守渡人挑高了灯笼。"))
  const idxCurrentInput = serialized.findIndex((s) => s.includes("在渡口扎营。"))
  // Silent turns' `told` interludes stay in exact chronological order between past exchanges and before current input
  assert.ok(idxTurn1 >= 0 && idxTurn1 < idxMidInterlude)
  assert.ok(idxMidInterlude < idxTurn3)
  assert.ok(idxTurn3 < idxTailInterlude)
  assert.ok(idxTailInterlude < idxCurrentInput)

  const conflictingNarrateInput = {
    card: roadCard,
    turns: allTurns,
    history: [{ role: "user" as const, text: "出发。" }],
    input: { text: "在渡口扎营。" },
  }
  assert.throws(
    () => compileNarratePrompt(conflictingNarrateInput),
    (e: unknown) => e instanceof CapabilityError && e.code === "rejected",
  )
  await assert.rejects(
    narrate({ ...conflictingNarrateInput, model }),
    (e: unknown) => e instanceof CapabilityError && e.code === "rejected",
  )
  await assert.rejects(
    (async () => {
      for await (const _ of narrateStream({ ...conflictingNarrateInput, model })) {
        // should fail before emitting any frame
      }
    })(),
    (e: unknown) => e instanceof CapabilityError && e.code === "rejected",
  )
  const narrateExit = await Effect.runPromiseExit(narrateEffect({ ...conflictingNarrateInput, model }))
  assert.equal(narrateExit._tag, "Failure")
  assert.deepEqual(
    narrateExit.cause.reasons.map((r) => r._tag),
    ["Fail"],
  )
  const streamExit = await Effect.runPromiseExit(
    Stream.runCollect(narrateStreamEffect({ ...conflictingNarrateInput, model })),
  )
  assert.equal(streamExit._tag, "Failure")
  assert.deepEqual(
    streamExit.cause.reasons.map((r) => r._tag),
    ["Fail"],
  )

  const session = await createStorySession({ card: roadCard, sandbox, policy: { narrate: false, lookup: undefined } })
  try {
    // Explicit `undefined` on optional properties matches JSON wire round-trip behavior on previewAct and execute
    const previewed = await session.previewAct({ type: "walk", payload: undefined }, { seed: undefined })
    assert.deepEqual(previewed.state, { mile: 1, notes: 0 })
    const undefExecEvents = await collectEvents(session, {
      kind: "advance",
      action: { type: "walk", payload: undefined },
      input: { text: "走一步。", note: undefined },
      stages: { narrate: false },
    })
    assert.ok(!undefExecEvents.some((e) => e.kind === "error"), JSON.stringify(undefExecEvents))
    assert.equal((await session.timeline()).nodes.length, 1)

    const view = { id: "page", html: "<p></p>" }
    const projectLatestSnapshot = async () =>
      projectFrontendSnapshot({
        view,
        latest: true,
        interactive: true,
        state: { mile: 1 },
        turn: null,
        revision: (await session.timeline()).revision,
        status: { phase: "idle", busy: false, streaming: false, runId: null },
      })
    let onLoad: (() => void) | undefined
    let guestPort: MessagePort | undefined
    const frame: FrontendFrame = {
      addEventListener: (_type, fn) => {
        onLoad = fn
      },
      removeEventListener: () => {},
      contentWindow: {
        postMessage: (_msg, _origin, ports) => {
          guestPort = ports[0]
        },
      },
    }
    const host = mountFrontendHost(frame, {
      viewId: view.id,
      initialSnapshot: await projectLatestSnapshot(),
      onRpc: async (call) => {
        if (call.method === "command") {
          for await (const event of session.execute(call.command)) {
            if (event.kind === "error") {
              const snapshot = await projectLatestSnapshot()
              throw new RpcRefused({ code: event.code, message: event.message, revision: snapshot.revision, snapshot })
            }
          }
          return { snapshot: await projectLatestSnapshot() }
        }
        return {}
      },
    })
    try {
      onLoad?.()
      const ack = await new Promise<{ ok: boolean; code?: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("ack timeout")), 2000)
        guestPort!.onmessage = ({ data }) => {
          if (data.kind === "ack") {
            clearTimeout(timer)
            resolve(data)
          }
        }
        guestPort!.postMessage({ kind: "ready" })
        guestPort!.postMessage({
          kind: "rpc",
          reqId: 1,
          call: {
            method: "command",
            command: { kind: "advance", action: { type: "walk" }, expectedRevision: "stale" },
          },
        })
      })
      assert.equal(ack.ok, false)
      assert.equal(ack.code, "stale-revision")
      assert.equal((await session.timeline()).nodes.length, 1)
    } finally {
      host.close()
      guestPort?.close()
    }
  } finally {
    await session.close()
  }
})
