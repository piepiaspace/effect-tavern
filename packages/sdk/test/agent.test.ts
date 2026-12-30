// A role on its own (`@effect-tavern/sdk/agent`): one the app wrote or a built-in one, its work run on the app's words
// and model, with the request it opened with to look at; the app's own tools, check, mailbox and listener in its loop.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake, fakeText, type FakeCall, type FakeReply } from "@effect-tavern/provider"
import { fakeDecision } from "@effect-tavern/provider/src/decide.ts"
import { tavern } from "@effect-tavern/sdk"
import {
  agentTool,
  BUILTIN_AGENTS,
  COMPANION_AGENTS,
  compileAgentPrompt,
  HOUSE_AGENTS,
  makeAgentMailbox,
  runAgent,
  streamAgent,
  type AgentDefinition,
  type AgentEvent,
  type AgentFrame,
  type AgentRunInput,
  type CheckedAgentRunInput,
} from "@effect-tavern/sdk/agent"
import { runAgent as runAgentEffect, streamAgent as streamAgentEffect } from "@effect-tavern/sdk/agent/effect"
import { narrate, narrateStream } from "@effect-tavern/sdk/narrate"
import { Effect, Schema, Stream } from "effect"
import { refusal } from "./support.ts"

const oneshot = { packs: [], cadence: "oneshot" as const, budget: {} }
const archivist = {
  id: "app:archivist",
  name: "Archivist",
  description: "Keeps a town's records.",
  capabilities: [],
  knowledge: [{ id: "guide", defaultMode: "always" }],
  works: {
    tell: {
      ...oneshot,
      prompt: {
        parts: [
          { kind: "hat", slot: "lead" },
          { kind: "delivery" },
          { kind: "literal", role: "system", zone: "static", text: "You keep the town's records." },
          { kind: "knowledge" },
          { kind: "additions" },
          { kind: "hat", slot: "head" },
          { kind: "input", slot: "history" },
          { kind: "input", slot: "question" },
          { kind: "hat", slot: "tail" },
        ],
      },
      completion: { kind: "prose", exploration: { maxSteps: 4 } },
    },
    index: {
      ...oneshot,
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "Index the record." },
          { kind: "input", slot: "record" },
        ],
      },
      completion: { kind: "json", exploration: { maxSteps: 3 } },
    },
    answer: {
      ...oneshot,
      prompt: { parts: [{ kind: "input", slot: "question" }] },
      completion: { kind: "text", tools: true },
    },
    weigh: { ...oneshot, prompt: { parts: [] }, completion: { kind: "decision" } },
  },
} satisfies AgentDefinition

const pages = [
  {
    id: "guide",
    title: "Filing",
    sections: [{ anchor: "a", heading: "Order", text: "File by year, then by street." }],
  },
]
const hat = {
  id: "clerk",
  name: "Clerk",
  narrate: {
    head: [{ role: "system" as const, text: "Speak as {{user}}'s clerk." }],
    tail: [{ role: "assistant" as const, text: "From the ledger:" }],
  },
}
const year = {
  type: "object",
  properties: { year: { type: "integer" } },
  required: ["year"],
  additionalProperties: false,
}

const names = (o: FakeCall) => o.tools?.map((t) => t.name) ?? []
const seen = (o: FakeCall) => o.prompt.map(fakeText).join("\n")
/** Every message with its parts whole: a tool's answers too. */
const wire = (o: FakeCall) => JSON.stringify(o.prompt)
const call = (name: string, input: unknown): FakeReply => ({ text: "", toolCalls: [{ name, input }] })
/** The tool answer a request ends with, as the model reads it. */
const lastResult = (o: FakeCall) => {
  const part = (o.prompt.at(-1)!.content as readonly { type: string; output?: { value?: unknown } }[]).at(-1)
  assert.equal(part?.type, "tool-result")
  return String(part.output?.value)
}
/** A model that answers each request in turn, and the requests it was sent. */
const replies = (...answers: (FakeReply | ((o: FakeCall) => FakeReply))[]) => {
  const sent: FakeCall[] = []
  const model = fake((o) => {
    const next = answers[sent.push(o) - 1]
    assert.ok(next, `request ${sent.length} was not expected`)
    return typeof next === "function" ? next(o) : next
  })
  return { model, sent }
}
const collect = async <A>(frames: AsyncIterable<AgentFrame<A>>) => {
  let text = ""
  const outputs = []
  for await (const f of frames)
    if (f.kind === "output") outputs.push(f.output)
    else if (f.part.type === "text-delta") text += f.part.text
  assert.equal(outputs.length, 1)
  return { text, output: outputs[0] }
}

const tell = {
  agent: archivist,
  work: "tell",
  delta: { works: { tell: { userAdditions: "Answer in one line.", effort: "low" as const } } },
  hat,
  names: { user: "Mara" },
  pages,
  materials: {
    history: [
      { role: "user" as const, text: "Who built the mill?" },
      { role: "assistant" as const, text: "The Orrs." },
    ],
    question: "And the bridge?",
  },
}

test("a role the app wrote answers in prose under a Hat and the call's settings, and shows the request it sent", async () => {
  const { model, sent } = replies({ text: "Built in 1840.", usage: { input: 30, output: 5 } })
  const { text, output } = await collect(streamAgent({ ...tell, model: { ...model, prefill: true } }))
  assert.equal(text, "Built in 1840.")
  assert.ok(output.kind === "prose")
  assert.deepEqual(
    [output.text, output.status, output.agent, output.work, output.execution, output.effort, output.steps],
    ["Built in 1840.", "generated", "app:archivist", "tell", "direct", "low", 1],
  )
  assert.deepEqual([output.usage.input, output.usage.output], [30, 5])
  const { messages, traces, omitted } = output.prompt
  assert.deepEqual(
    messages.map((m) => m.role),
    sent[0].prompt.map((m) => m.role),
  )
  assert.equal(traces.length, messages.length)
  assert.deepEqual(omitted, [])
  const read = seen(sent[0])
  for (const part of ["You keep the town's records.", "File by year", "Answer in one line.", "Speak as Mara's clerk."])
    assert.ok(read.includes(part), part)
  // each part is traced to where it came from
  const of = (needle: string) => traces.find((t) => JSON.stringify(messages[t.index]).includes(needle))
  assert.equal(of("Speak as Mara's clerk.")?.source?.kind, "hat")
  assert.equal(of("And the bridge?")?.source?.path, "materials.question")
  assert.equal(of("The Orrs.")?.zone, "history")

  // the same document with no model, and the role's own instructions apart from the material
  const compiled = compileAgentPrompt(tell)
  assert.deepEqual(
    compiled.messages.map((m) => m.role),
    messages.map((m) => m.role),
  )
  assert.equal(compiled.execution, "direct")
  assert.ok(compiled.instructions.system.includes("Speak as {{user}}'s clerk."))
  assert.ok(!compiled.instructions.system.includes("And the bridge?"))
})

test("a Hat's prefill and delivery tool stay out of a loop, and the run says so", async () => {
  const delivering = { ...hat, deliver: "tool" as const, tool: { name: "hand_over" } }
  const look = agentTool({
    description: "Look a year up.",
    input: Schema.Struct({ of: Schema.String }),
    execute: ({ of }) => ({ of, year: 1840 }),
  })
  const { model, sent } = replies(call("look", { of: "bridge" }), call("deliver", { text: "In 1840." }))
  const { text, output } = await collect(streamAgent({ ...tell, hat: delivering, tools: { look }, model }))
  assert.equal(text, "In 1840.")
  assert.ok(output.kind === "prose")
  assert.deepEqual([output.text, output.execution, output.steps], ["In 1840.", "agent", 2])
  assert.deepEqual(names(sent[0]).sort(), ["deliver", "look", "read_output"])
  assert.ok(!seen(sent[0]).includes("From the ledger:"))
  assert.match(wire(sent[1]), /1840/)
  assert.deepEqual(
    output.prompt.omitted.map((o) => [o.category, o.id]),
    [
      ["hat", "hat.deliver"],
      ["hat", "hat.toolChoice"],
      ["hat", "hat.tool"],
      ["hat", "narrate.tail[0]"],
    ],
  )
  assert.equal(output.prompt.tool, undefined)
  // compiled for a call with tools, the document says the same
  assert.deepEqual(
    compileAgentPrompt({ ...tell, hat: delivering, equipped: true }).omitted.map((o) => o.id),
    output.prompt.omitted.map((o) => o.id),
  )
  // in one request, the Hat's own tool delivers
  const direct = replies(call("hand_over", { text: "In 1840." }))
  const handed = await runAgent({
    ...tell,
    hat: { ...delivering, narrate: { head: hat.narrate.head } },
    model: direct.model,
  })
  assert.ok(handed.kind === "prose")
  assert.equal(handed.text, "In 1840.")
  assert.equal(handed.prompt.tool?.name, "hand_over")
})

test("a JSON work answers in the call's own shape, in one request", async () => {
  const { model } = replies({ text: '{"year":1840}' })
  const out = await runAgent({
    agent: archivist,
    work: "index",
    materials: { record: "The bridge, 1840." },
    outputSchema: year,
    model,
  })
  assert.ok(out.kind === "json")
  assert.deepEqual(out.value, { year: 1840 })
  assert.deepEqual([out.execution, out.steps], ["direct", 1])
})

test("a check refuses a loop's answer as invalid_commit, and the model puts it right", async () => {
  const { model, sent } = replies(call("commit", { year: 40 }), call("commit", { year: 1840 }))
  const out = await runAgent({
    agent: archivist,
    work: "index",
    execution: "agent",
    materials: { record: "The bridge, 1840." },
    outputSchema: year,
    validate: (value) => {
      const { year: of } = value as { year: number }
      return of > 1000
        ? { ok: true, value: new Date(Date.UTC(of, 0)) }
        : { ok: false, message: "a year has four digits" }
    },
    model,
  })
  assert.ok(out.kind === "json")
  assert.equal(out.value.getUTCFullYear(), 1840) // what the check took it as
  assert.equal(sent.length, 2)
  assert.match(wire(sent[1]), /invalid_commit/)
  assert.match(wire(sent[1]), /a year has four digits/)
  // with one request there is no model turn to put it right in
  const once = refusal(
    runAgent({
      agent: archivist,
      work: "index",
      materials: { record: "The bridge." },
      outputSchema: year,
      validate: () => ({ ok: false, message: "never" }),
      model: fake(() => ({ text: '{"year":1840}' })),
    }),
  )
  assert.equal((await once).code, "model-fault")
})

test("a tool's result over 8 KiB is kept whole and read a page at a time, and nothing is lost", async () => {
  const ledger = `${"册".repeat(6000)}END`
  const read: string[] = []
  let kept = ""
  const next = (o: FakeCall): FakeReply => {
    const answer = lastResult(o)
    const hash = /blob (\S+);/.exec(answer)?.[1]
    if (hash) {
      kept = hash
      assert.ok(answer.includes("the middle left out"))
      return call("read_output", { hash })
    }
    const page = (JSON.parse(answer) as { value: { text: string; nextOffset?: number } }).value
    assert.ok(new TextEncoder().encode(page.text).length <= 8 * 1024)
    read.push(page.text)
    return page.nextOffset === undefined
      ? { text: "Read." }
      : call("read_output", { hash: kept, offset: page.nextOffset })
  }
  const { model, sent } = replies(call("ledger", {}), next, next, next, next)
  const out = await runAgent({
    agent: archivist,
    work: "answer",
    materials: { question: "All of it." },
    tools: { ledger: agentTool({ description: "The ledger.", input: { type: "object" }, execute: () => ledger }) },
    model,
  })
  assert.ok(out.kind === "text")
  assert.equal(out.text, "Read.")
  assert.equal(read.length, 3)
  assert.equal(read.join(""), ledger)
  // there from the first request, so the tools a cached prefix holds never change
  assert.ok(names(sent[0]).includes("read_output"))
  assert.deepEqual(names(sent[0]), names(sent[4]))
})

test("a loop that spends its steps looking still answers in the step kept for it", async () => {
  const { model, sent } = replies(call("look", { of: "bridge" }), call("look", { of: "mill" }), (o) => {
    assert.match(wire(o), /the last step: look, read_output will not run/)
    return call("commit", { year: 1840 })
  })
  const looked: string[] = []
  const out = await runAgent({
    agent: archivist,
    work: "index",
    materials: { record: "The bridge." },
    outputSchema: year,
    tools: {
      look: agentTool({
        description: "Look a year up.",
        input: Schema.Struct({ of: Schema.String }),
        probe: true,
        execute: async ({ of }) => void looked.push(of),
      }),
    },
    model,
  })
  assert.ok(out.kind === "json")
  assert.deepEqual([out.value, out.steps, looked], [{ year: 1840 }, 3, ["bridge", "mill"]])
  assert.equal(sent.length, 3)
})

test("a tool's bad input and its failure are the model's to read, not the run's end", async () => {
  const { model } = replies(
    call("street", { name: 7 }),
    (o) => {
      assert.match(lastResult(o), /invalid_tool_call/)
      return call("street", { name: "Elm" })
    },
    (o) => {
      assert.deepEqual(JSON.parse(lastResult(o)), { ok: false, code: "no_such_street", message: "no Elm here" })
      return call("sum", { a: 1 })
    },
    (o) => {
      assert.deepEqual(JSON.parse(lastResult(o)), { ok: true, value: 2 })
      return { text: "No Elm Street." }
    },
  )
  const out = await runAgent({
    agent: archivist,
    work: "answer",
    materials: { question: "Elm?" },
    tools: {
      street: agentTool({
        description: "A street.",
        input: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
        execute: ({ name }) => {
          throw Object.assign(new Error(`no ${name as string} here`), { code: "no_such_street" })
        },
      }),
      sum: agentTool({
        description: "One more.",
        input: Schema.Struct({ a: Schema.Number }),
        execute: ({ a }) => Effect.succeed(a + 1),
      }),
    },
    model,
  })
  assert.ok(out.kind === "text")
  assert.equal(out.text, "No Elm Street.")
})

test("a mailbox steers a loop while it runs and follows it up when it would end; a listener hears it all", async () => {
  const mailbox = makeAgentMailbox()
  mailbox.followUp({ role: "user", content: "And who paid?" })
  const events: AgentEvent[] = []
  const { model, sent } = replies(
    call("look", {}),
    (o) => {
      assert.match(seen(o), /Only the stone one/)
      return { text: "In 1840." }
    },
    (o) => {
      assert.match(seen(o), /And who paid/)
      return { text: "The parish." }
    },
  )
  const { text, output } = await collect(
    streamAgent({
      agent: archivist,
      work: "answer",
      materials: { question: "When was the bridge built?" },
      tools: {
        look: agentTool({
          description: "Look.",
          input: Schema.Struct({}),
          execute: (_, { onUpdate }) => {
            onUpdate?.({ label: "shelf 2" })
            mailbox.steer({ role: "user", content: "Only the stone one." })
            return "two bridges"
          },
        }),
      },
      mailbox,
      onEvent: (e) => void events.push(e),
      model,
    }),
  )
  assert.equal(sent.length, 3)
  assert.equal(text, "In 1840.The parish.")
  assert.ok(output.kind === "text")
  assert.deepEqual([output.text, output.status, output.steps], ["The parish.", "generated", 3])
  // the request it opened with, not what the loop added
  assert.equal(output.prompt.messages.length, 1)
  assert.equal(output.prompt.traces.length, 1)
  const kinds = new Set<string>(events.map((e) => e.kind))
  for (const kind of ["step-start", "text", "tool-start", "tool-update", "tool-end", "mailbox-admitted"])
    assert.ok(kinds.has(kind), kind)
})

test("a decision work asks the decision model, and says so when there is none", async () => {
  const weigh = {
    agent: archivist,
    work: "weigh",
    decide: {
      state: "The bridge is stone.",
      questions: { stone: { type: "boolean" as const, instructions: "Is it stone?" } },
    },
    model: fake(() => assert.fail("no language model is asked")),
  }
  assert.equal((await refusal(runAgent(weigh))).code, "no-model")
  const asked: unknown[] = []
  const decision = fakeDecision(({ state }) => {
    asked.push(state)
    return { stone: { type: "boolean", probability: 0.9 } }
  })
  const out = await runAgent({ ...weigh, decision })
  assert.ok(out.kind === "decision")
  assert.deepEqual(out.answers, { stone: { type: "boolean", probability: 0.9 } })
  assert.deepEqual(asked, ["The bridge is stone."])
})

test("a built-in role runs by its id; what a call asks that its work cannot do is refused before any model", async () => {
  const { model, sent } = replies({ text: "Saving a card" })
  const out = await runAgent({
    agent: "builtin:sweep",
    work: "title",
    materials: { conversation: "How do I save a card?" },
    model,
  })
  assert.ok(out.kind === "text")
  assert.equal(out.text, "Saving a card")
  assert.ok(BUILTIN_AGENTS.some((a) => a.id === out.agent))
  assert.match(seen(sent[0]), /How do I save a card/)

  const silent = fake(() => assert.fail("no model is asked"))
  const no = async (asks: AgentRunInput, says: RegExp) => {
    const e = await refusal(runAgent({ ...asks, model: silent }))
    assert.deepEqual([e.capability, e.code], ["agent", "rejected"])
    assert.match(e.message, says)
  }
  const index = { agent: archivist, work: "index", materials: { record: "x" } }
  const { hat: _, ...bare } = tell
  const tool = agentTool({ description: "x", input: { type: "object" }, execute: () => null })
  await no({ agent: "builtin:nobody", work: "x" }, /No agent builtin:nobody/)
  await no({ ...index, work: "sing" }, /sing/)
  await no(index, /outputSchema/)
  await no({ ...index, outputSchema: { type: "array" } }, /type "object"/)
  await no({ ...tell, outputSchema: year }, /takes no outputSchema/)
  await no({ ...index, outputSchema: year, materials: { recrod: "x" } }, /no "recrod" in its prompt: record/)
  await no({ ...index, outputSchema: year, hat }, /wears no Hat/)
  await no({ ...index, outputSchema: year, tools: { commit: tool } }, /"commit"/)
  await no({ ...index, outputSchema: year, tools: { tool }, execution: "direct" }, /need the loop/)
  await no({ agent: "builtin:sweep", work: "title", materials: { conversation: "x" }, tools: { tool } }, /one request/)
  await no({ agent: archivist, work: "answer" }, /nothing to read/)
  await no({ ...bare, delta: { works: { tell: { hat: "gone" } } } }, /No Hat gone/)
  await no({ ...tell, delta: { externalMcp: [{ serverId: "files", tools: ["x"] }] } }, /outside tools/)
})

test("a tavern takes the same call as JSON and streams it; a compiled handle stays in process", async () => {
  const sent: { url: string; body: unknown }[] = []
  const output = { kind: "prose", text: "In 1840.", status: "generated" }
  const frames = [
    { kind: "delta", part: { type: "text-delta", id: "1", text: "In 1840." } },
    { kind: "output", output },
  ]
  const on = tavern("http://tavern.test", {
    fetch: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body as string) })
      return new Response(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "event: end\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      })
    },
  })
  assert.deepEqual(await runAgent({ ...tell, onEvent: undefined, model: on }), output)
  assert.deepEqual(await collect(streamAgent({ ...tell, model: on })), { text: "In 1840.", output })
  assert.deepEqual(await Effect.runPromise(runAgentEffect({ ...tell, model: on })), output)
  assert.equal(sent.length, 3)
  assert.equal(sent[0].url, "http://tavern.test/api/capabilities/agent.run")
  assert.deepEqual(sent[0].body, JSON.parse(JSON.stringify(tell)))

  const tools = { look: agentTool({ description: "x", input: { type: "object" }, execute: () => null }) }
  const handles: Partial<AgentRunInput>[] = [{ tools }, { mailbox: makeAgentMailbox() }, { onEvent: () => {} }]
  const validate: CheckedAgentRunInput<unknown>["validate"] = (value) => ({ ok: true, value })
  for (const refused of [
    () => runAgent({ ...tell, validate, model: on }),
    () => collect(streamAgent({ ...tell, validate, model: on })),
    ...handles.flatMap((handle) => [
      () => runAgent({ ...tell, ...handle, model: on }),
      () => collect(streamAgent({ ...tell, ...handle, model: on })),
    ]),
  ]) {
    const e = await refusal(refused())
    assert.deepEqual(
      [e.capability, e.code, e.message],
      ["agent", "rejected", "agent.run: a compiled handle stays in process; a tavern takes JSON"],
    )
  }
  assert.equal(sent.length, 3)
})

/** A tavern answering with these SSE bytes; `open`, the answer goes on until its reader cancels it. */
const streaming = (body: string, open = false) => {
  const seen = { asked: 0, cancelled: 0 }
  const on = tavern("http://tavern.test", {
    fetch: async () => {
      seen.asked++
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (c) => {
            c.enqueue(new TextEncoder().encode(body))
            if (!open) c.close()
          },
          cancel: () => {
            seen.cancelled++
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { on, seen }
}
const sse = (...frames: unknown[]) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")
const delta = { kind: "delta", part: { type: "text-delta", id: "1", text: "In 18" } }
const output = { kind: "output", output: { kind: "prose", text: "In 1840.", status: "generated" } }
const END = "event: end\n\n"

test("the companions that ship are known by id here as on a tavern, under the settings a call gives them", async () => {
  assert.deepEqual(HOUSE_AGENTS, [...BUILTIN_AGENTS, ...COMPANION_AGENTS])
  const materials = { scene: "A stone bridge at dusk.", task: "Draw it." }
  for (const { id, name } of COMPANION_AGENTS) {
    const asked = { agent: id, work: "media", materials }
    const compiled = compileAgentPrompt(asked)
    assert.deepEqual([compiled.execution, compiled.capabilities], ["direct", []], name)
    const { model, sent } = replies({ text: '{"year":1840}' }, { text: '{"year":1841}' })
    const out = await runAgent({ ...asked, outputSchema: year, model })
    assert.deepEqual([out.agent, out.kind === "json" && out.value], [id, { year: 1840 }])
    assert.deepEqual(
      sent[0].prompt.map((m) => m.role),
      compiled.messages.map((m) => m.role),
    )
    const roles = { settings: { [id]: { works: { media: { userAdditions: "In ink." } } } } }
    await runAgent({ ...asked, outputSchema: year, roles, model })
    assert.ok(!seen(sent[0]).includes("In ink."))
    assert.ok(seen(sent[1]).includes("In ink."))
  }
})

test("a tavern's stream is a success only as deltas, one output and its end; every face fails alike", async () => {
  const broken = {
    "cut after a delta": sse(delta),
    "cut after its output": sse(delta, output),
    "ended with no output": sse(delta) + END,
    "ended with nothing": END,
    empty: "",
    "two outputs": sse(output, output) + END,
    "a delta after its output": sse(output, delta) + END,
  }
  const scene = { card: { id: "road", title: "Road" }, input: { text: "x" } } as unknown as Parameters<
    typeof narrate
  >[0]
  for (const [how, body] of Object.entries(broken)) {
    const { on } = streaming(body)
    const got: string[] = []
    const followed = async (frames: AsyncIterable<{ readonly kind: string }>) => {
      for await (const f of frames) got.push(f.kind)
    }
    for (const face of [
      () => runAgent({ ...tell, model: on }),
      () => followed(streamAgent({ ...tell, model: on })),
      () => Effect.runPromise(runAgentEffect({ ...tell, model: on })),
      () => Effect.runPromise(Stream.runDrain(streamAgentEffect({ ...tell, model: on }))),
      () => narrate({ ...scene, model: on }),
      () => followed(narrateStream({ ...scene, model: on })),
    ])
      assert.equal((await refusal(face)).code, "unreachable", how)
    // what was written is still read as it comes, and no output of a stream that broke is
    assert.ok(!got.includes("output"), how)
    assert.equal(got.length, body.startsWith(sse(delta)) ? 2 : 0, how)
  }
  // the tavern's own failure is told as it is, after an output too
  const error = { kind: "error", code: "model-fault", message: "cut" }
  for (const body of [sse(delta, error) + END, sse(output, error) + END])
    assert.equal((await refusal(collect(streamAgent({ ...tell, model: streaming(body).on })))).code, "model-fault")
})

test("a break or an aborted signal cancels the tavern's answer; the break is silent and the abort is told", async () => {
  const left = streaming(sse(delta), true)
  for await (const f of streamAgent({ ...tell, model: left.on })) {
    assert.equal(f.kind, "delta")
    break
  }
  assert.equal(left.seen.cancelled, 1)

  for (const follow of [streamAgent, narrateStream] as unknown as (typeof streamAgent)[]) {
    const { on, seen } = streaming(sse(delta), true)
    const stop = new AbortController()
    const got: string[] = []
    await assert.rejects(async () => {
      for await (const f of follow({ ...tell, model: on, signal: stop.signal })) {
        got.push(f.kind)
        stop.abort()
      }
    }, /interrupted/)
    assert.deepEqual([got, seen.cancelled], [["delta"], 1])
    // aborted before it began, nothing is asked
    await assert.rejects(collect(follow({ ...tell, model: on, signal: stop.signal })), /interrupted/)
    assert.equal(seen.asked, 1)
  }
  // a signal that never aborts changes nothing
  const whole = streaming(sse(delta, output) + END)
  const { signal } = new AbortController()
  assert.equal((await collect(streamAgent({ ...tell, model: whole.on, signal }))).text, "In 18")
})

test("an aborted signal stops a loop in process, its tool told", async () => {
  const stop = new AbortController()
  let told = false
  const wait = agentTool({
    description: "Wait.",
    input: { type: "object" },
    execute: (_, { signal }) =>
      new Promise(() => {
        signal.addEventListener("abort", () => (told = true))
        stop.abort()
      }),
  })
  const { model, sent } = replies(call("wait", {}))
  await assert.rejects(
    collect(
      streamAgent({
        agent: archivist,
        work: "answer",
        materials: { question: "When?" },
        tools: { wait },
        model,
        signal: stop.signal,
      }),
    ),
    /interrupted/,
  )
  assert.deepEqual([told, sent.length], [true, 1])
})

test("roles or a model that cannot be used fail the call as a CapabilityError, and nothing throws where it is made", async () => {
  const silent = fake(() => assert.fail("no model is asked"))
  const scribe = {
    id: "scribe",
    name: "Scribe",
    description: "Writes.",
    capabilities: [],
    knowledge: [],
    works: { sing: { ...oneshot, prompt: { parts: [] }, completion: { kind: "json" } } },
  } satisfies AgentDefinition
  const bad = {
    "a companion's work": [{ roles: { card: { id: "town", agents: [scribe] } }, model: silent }, /cannot do "sing"/],
    "a roles field": [{ roles: { setings: {} } as object, model: silent }, /setings/],
    "a model's url": [{ model: { url: "nowhere", key: "k", model: "m" } }, /absolute URL/],
    "a stage's model": [{ model: () => ({ url: "nowhere", key: "k", model: "m" }) }, /absolute URL/],
  } as const
  for (const [what, [on, says]] of Object.entries(bad)) {
    const effect = runAgentEffect({ ...tell, ...on })
    assert.ok(Effect.isEffect(effect), what)
    const promise = runAgent({ ...tell, ...on })
    const frames = streamAgent({ ...tell, ...on })
    for (const e of [
      await refusal(Effect.runPromise(effect)),
      await refusal(promise),
      await refusal(collect(frames)),
      await refusal(Effect.runPromise(Stream.runDrain(streamAgentEffect({ ...tell, ...on })))),
    ]) {
      assert.deepEqual([e.capability, e.code], ["agent", "rejected"], what)
      assert.match(e.message, says)
    }
  }
})

test("a tool by JSON Schema takes an object, and says so where it is made", () => {
  assert.throws(() => agentTool({ description: "x", input: { type: "string" }, execute: () => null }), TypeError)
})
