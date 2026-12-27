import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import { fake, fakeText } from "@effect-tavern/provider"
import { chatBodies, storedInput } from "../src/attachment-cas.ts"
import { ChatInput, type ChatTurn } from "../src/chat.ts"
import { chatRequest } from "../src/chat-request.ts"
import { offstageCompiler } from "../src/capabilities/compile-prompt.ts"
import { HatId } from "../src/ids.ts"
import { ModelId, NodeId, type ObjectId, ProviderId } from "../src/ids.ts"
import {
  filled,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_HISTORY_ATTACHMENT_BYTES,
  MAX_TURN_ATTACHMENT_BYTES,
  TurnInput,
  type TextAttachment,
} from "../src/prompt-input.ts"
import { AdvanceCommand } from "../src/session-command.ts"
import { makeSession, type Session } from "../src/session.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { hashUtf8 } from "../src/storage.ts"
import { createStoryStore, storyEvidence } from "../src/story-store.ts"
import { chat, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const attachment: TextAttachment = { name: '"<旧卡>.yaml', mediaType: "text/yaml", text: "secret-雪 & <START>" }
const input = { text: "", attachments: [attachment] }

test("a line takes 8 attachments and 8 MiB of them together, never a NUL nor one with neither text nor hash", () => {
  const half = { ...attachment, text: "雨a".repeat(MAX_TURN_ATTACHMENT_BYTES / 8) }
  for (const schema of [ChatInput, TurnInput]) {
    const decode = (attachments: readonly object[]) => Schema.decodeUnknownSync(schema)({ text: "", attachments })
    const full = Array.from({ length: MAX_ATTACHMENTS_PER_TURN }, () => attachment)
    decode(full)
    assert.throws(() => decode([...full, attachment]))
    decode([half, half])
    // the text's own size counts, whatever size it came with
    assert.throws(() => decode([half, { ...half, text: `${half.text}x`, byteLen: 1 }]), /8 MiB/)
    assert.throws(() => decode([{ ...attachment, text: "a\0b" }]), /NUL/)
    assert.throws(() => decode([{ name: "a.txt", mediaType: "text/plain" }]), /no text/)
  }
  assert.deepEqual(Schema.decodeUnknownSync(AdvanceCommand)({ kind: "advance", input }).input, input)
  assert.ok(!filled({ text: " ", note: " ", refs: [], attachments: [] }))
})

test("chat sends the line, the attachments as written, then the pointers, and keeps the signed reasoning boundary", () => {
  const refs = [
    { kind: "card", label: "雨夜酒馆", id: "rainy-tavern" },
    { kind: "doc", label: "Guide", id: "skill/card-author" },
  ] as const
  const spec = {
    format: "anthropic",
    reasoningBack: true,
    ceiling: null,
    path: [],
    systemPrompt: "standing",
    run: { provider: ProviderId.make("p"), model: ModelId.make("m"), hasSystemPrompt: true, windowCeiling: null },
  } as const
  const plain = chatRequest({ ...spec, input: { text: "hello" } })
  const rich = chatRequest({ ...spec, input: { ...input, text: "hello", refs } })
  assert.equal(plain.thinkingPrefix, rich.thinkingPrefix)
  assert.deepEqual(plain.messages[0], rich.messages[0])
  assert.deepEqual(rich.messages.slice(1), [
    {
      role: "user",
      content: `hello

<reference_attachments>
<attachment name="&quot;&lt;旧卡&gt;.yaml" media_type="text/yaml">
secret-雪 & <START>
</attachment>
</reference_attachments>

<references>
- card "雨夜酒馆" id=rainy-tavern -> read with cards_read
- doc "Guide" id=skill/card-author -> read with docs_read
</references>`,
    },
  ])
  assert.equal(rich.traces.length, rich.messages.length)
  assert.equal(rich.traces.at(-1)?.source?.label, "input")
  assert.equal(rich.traces.at(-1)?.spans[0]?.source.kind, "runtime")
})

test("Agent chat assembles compatible Hat slots intact with traces (conflicts are rejected upstream by prepareChat)", () => {
  const hat = {
    id: HatId.make("agent-hat"),
    name: "Agent Hat",
    narrate: {
      lead: [{ role: "system" as const, text: "LEAD" }],
      head: [{ role: "system" as const, text: "HEAD" }],
      turn: [{ role: "user" as const, text: "TURN" }],
      tail: [
        { role: "system" as const, text: "TAIL-COMPATIBLE" },
        { role: "tool" as const, toolName: "lookup", toolInput: "{}", text: "DONE" },
      ],
    },
  }
  const result = chatRequest({
    format: "openai-compatible",
    ceiling: null,
    path: [],
    input: { text: "next" },
    run: {
      provider: ProviderId.make("p"),
      model: ModelId.make("m"),
      mode: "agent",
      hasSystemPrompt: false,
      windowCeiling: null,
    },
    hat,
  })
  const text = result.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("\n")
  assert.match(text, /LEAD/)
  assert.match(text, /HEAD/)
  assert.match(text, /TURN/)
  assert.match(text, /TAIL-COMPATIBLE/)
  assert.ok(result.messages.some((message) => message.role === "tool"))
  assert.ok(
    result.messages.some(
      (message) =>
        message.role === "assistant" &&
        typeof message.content !== "string" &&
        message.content.some((part) => part.type === "tool-call"),
    ),
  )
  assert.equal(result.omitted.length, 0)
  assert.equal(result.traces.length, result.messages.length)
  assert.ok(result.traces.some((trace) => trace.source?.hatSlot === "head"))
})

test("past attachments go back whole while 64 KiB lasts, the newest first; one that does not is its opening and its hash", () => {
  const large = "OLD " + "x".repeat(MAX_HISTORY_ATTACHMENT_BYTES)
  const bodies = new Map<ObjectId, string>()
  const turn = (id: number, text: string): ChatTurn => ({
    id: NodeId.make(id),
    parent: id === 0 ? null : NodeId.make(id - 1),
    input: storedInput({ text: "line", attachments: [{ ...attachment, text }] }, bodies),
    status: "generated",
    steps: [{ parts: [{ type: "text", text: "noted" }] }],
  })
  const path = [turn(0, "SMALL AND OLD"), turn(1, large), turn(2, "SMALL AND NEW")]
  const read: ObjectId[] = []
  const lines = (mode: "agent" | "playground") =>
    chatRequest({
      format: "anthropic",
      ceiling: null,
      path,
      input: { text: "next" },
      readBodies: (hashes) => (read.push(...hashes), bodies),
      run: {
        provider: ProviderId.make("p"),
        model: ModelId.make("m"),
        mode,
        hasSystemPrompt: false,
        windowCeiling: null,
      },
    })
      .messages.filter((m) => m.role === "user")
      .map((m) => (typeof m.content === "string" ? m.content : ""))
  const [old, omitted, recent] = lines("agent")
  assert.ok(old.includes("SMALL AND OLD") && recent.includes("SMALL AND NEW"))
  assert.ok(omitted.includes(hashUtf8(large)) && omitted.includes('read_with="read_output"'))
  assert.ok(omitted.includes("OLD xxx") && omitted.length < 1000)
  assert.ok(!read.includes(hashUtf8(large))) // never loaded only to be left out
  assert.ok(!lines("playground")[1].includes("read_with"))
})

test("Agent folds an oversized current attachment with its readable content hash while Playground keeps it whole", () => {
  const text = "雪".repeat(12_000)
  const base = {
    format: "anthropic" as const,
    ceiling: null,
    path: [],
    input: { text: "inspect", attachments: [{ name: "card.json", mediaType: "application/json" as const, text }] },
    run: { provider: ProviderId.make("p"), model: ModelId.make("m"), hasSystemPrompt: false, windowCeiling: null },
  }
  const agent = chatRequest({ ...base, run: { ...base.run, mode: "agent" as const } }).messages.at(-1)!
  const agentText = typeof agent.content === "string" ? agent.content : JSON.stringify(agent.content)
  assert.match(agentText, new RegExp(`hash="${hashUtf8(text)}" omitted="true" read_with="read_output"`))
  const playground = chatRequest(base).messages.at(-1)!
  const playgroundText =
    typeof playground.content === "string" ? playground.content : JSON.stringify(playground.content)
  assert.ok(playgroundText.includes(text))
})

test("a run reads what its own branch names and what its tools put away, never a body only another branch names", () => {
  const stored = new Map<ObjectId, string>()
  const input = storedInput({ text: "", attachments: [{ ...attachment, name: "held.yaml" }] }, stored)
  const [hash] = [...stored.keys()]
  const other = hashUtf8("another branch's")
  stored.set(other, "another branch's")
  const pending = new Map<ObjectId, string>()
  const bodies = chatBodies([{ id: NodeId.make(0), input, steps: [] }], pending, () => stored)
  assert.deepEqual([bodies.read(hash), bodies.attachment(hash)], [attachment.text, attachment.text])
  assert.deepEqual([bodies.read(other), bodies.attachment(other)], [undefined, undefined])
  assert.deepEqual(
    bodies.attachments().map(({ name, node, turn }) => [name, node, turn]),
    [["held.yaml", 0, 0]],
  )
  // an output is the tools' to page back before its write and after it, and no attachment
  const output = hashUtf8("a long answer")
  bodies.keepOutput(output, "a long answer")
  assert.equal(bodies.read(output), "a long answer")
  pending.clear()
  stored.set(output, "a long answer")
  assert.deepEqual([bodies.read(output), bodies.attachment(output)], ["a long answer", undefined])
})

test("a story's attachment reaches narration, record and theater whole, again on a swipe, and stays out of spoken history", async () => {
  const text = `${attachment.text} ${"雨".repeat(400)} THE END`
  const line = { text: "", attachments: [{ ...attachment, text }] }
  const requests: string[] = []
  const model = fake((o) => {
    requests.push(o.prompt.map(fakeText).join("\n"))
    const doc = readStage(o)
    return doc.phase === "record"
      ? defaultAnswer(
          doc,
          doc.asked.length ? { options: ["a", "b", "c", "d"] } : { state: { scene: { place: "here", present: [] } } },
        )
      : { text: "The rain falls." }
  })
  // the store of a host outside the server (the SDK's), which answers for the bodies a node names
  const store = createStoryStore()
  const session: Session = makeSession({
    card: chat,
    rows: () => recordingPlayer,
    model: () => model,
    store,
    evidence: storyEvidence(store, () => session.log),
  })
  const perform = async (command: Parameters<Session["perform"]>[0]) => {
    requests.length = 0
    await Effect.runPromise(Stream.runDrain(session.perform(command)))
    return requests
  }
  const whole = (bodies: readonly string[]) => bodies.map((body) => body.split(text).length - 1)
  assert.deepEqual(whole(await perform({ kind: "advance", input: line })), [1, 1, 1])
  const node = session.log.head!
  assert.deepEqual(session.log.nodes.get(node)!.input, storedInput(line, new Map()))
  assert.doesNotMatch(JSON.stringify(store.read()), /THE END/)
  assert.deepEqual(whole(await perform({ kind: "swipe", node })), [1, 1, 1])
  assert.doesNotMatch(JSON.stringify(projectModelTranscript([...session.log.nodes.values()])), /secret-雪/)
  assert.doesNotMatch(
    (await perform({ kind: "advance", input: { text: "Again" } })).join(""),
    /secret-雪|reference_attachments/,
  )
})

test("compileOffstage preserves direct-mode Hat without emitting agent_protocol_incompatible omitted items", async () => {
  const hat = {
    id: HatId.make("direct-hat"),
    name: "Direct Hat",
    deliver: "tool" as const,
    toolChoice: "force" as const,
    tool: { name: "answer" },
    narrate: {
      tail: [{ role: "assistant" as const, text: "PREFILL" }],
    },
    review: {
      head: [{ role: "system" as const, text: "REVIEW-HEAD" }],
    },
  }
  const direct = await Effect.runPromise(
    offstageCompiler.run({
      stage: "record",
      input: {
        execution: "direct",
        stateSpec: {
          schema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
          initial: { place: "harbor" },
        },
        priorState: { place: "harbor" },
        scene: { kind: "facts", facts: "Rain fell." },
      },
      hat,
    }),
  )
  assert.deepEqual(direct.omitted ?? [], [])
  const agent = await Effect.runPromise(
    offstageCompiler.run({
      stage: "record",
      input: {
        execution: "agent",
        stateSpec: {
          schema: { type: "object", properties: { place: { type: "string" } }, required: ["place"] },
          initial: { place: "harbor" },
        },
        priorState: { place: "harbor" },
        scene: { kind: "facts", facts: "Rain fell." },
      },
      hat,
    }),
  )
  assert.ok(agent.omitted?.some((item) => item.reason === "agent_protocol_incompatible"))
})
