import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import { fake, fakeText } from "@effect-tavern/provider"
import { ChatInput, type ChatTurn } from "../src/chat.ts"
import { chatRequest } from "../src/chat-request.ts"
import { ModelId, NodeId, ProviderId } from "../src/ids.ts"
import {
  filled,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_HISTORY_ATTACHMENT_BYTES,
  MAX_TURN_ATTACHMENT_BYTES,
  TurnInput,
  type TextAttachment,
} from "../src/prompt-input.ts"
import { AdvanceCommand } from "../src/session-command.ts"
import { makeSession } from "../src/session.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { hashUtf8 } from "../src/storage.ts"
import { chat, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const attachment: TextAttachment = { name: '"<旧卡>.yaml', mediaType: "text/yaml", text: "secret-雪 & <START>" }
const input = { text: "", attachments: [attachment] }

test("shared chat and story decoders enforce 8 MiB turn budget, 8-file count and NUL limits", () => {
  const halfBudget = "a".repeat(MAX_TURN_ATTACHMENT_BYTES / 2)
  for (const schema of [ChatInput, TurnInput]) {
    const decode = Schema.decodeUnknownSync(schema)
    const eight = Array.from({ length: MAX_ATTACHMENTS_PER_TURN }, (_, i) => ({
      ...attachment,
      name: `f${i}.txt`,
      text: "ok",
    }))
    assert.equal(decode({ text: "", attachments: eight }).attachments?.length, MAX_ATTACHMENTS_PER_TURN)
    assert.throws(() => decode({ text: "", attachments: [...eight, attachment] }))
    // Two 4 MiB attachments fit in the 8 MiB per-turn budget; adding 1 more byte overflows it.
    assert.equal(
      decode({
        text: "",
        attachments: [
          { ...attachment, name: "a.txt", text: halfBudget },
          { ...attachment, name: "b.txt", text: halfBudget },
        ],
      }).attachments?.length,
      2,
    )
    assert.throws(() =>
      decode({
        text: "",
        attachments: [
          { ...attachment, name: "a.txt", text: halfBudget },
          { ...attachment, name: "b.txt", text: halfBudget + "x" },
        ],
      }),
    )
    assert.throws(() => decode({ text: "", attachments: [{ ...attachment, text: "a\0b" }] }))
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
})

test("chat history keeps newest attachments within 64 KiB and degrades older large ones with a read hint in Agent mode", () => {
  const oldBody = "OLD-BODY-" + "x".repeat(MAX_HISTORY_ATTACHMENT_BYTES)
  const recentBody = "RECENT-SMALL-BODY"
  const oldHash = hashUtf8(oldBody)
  const recentHash = hashUtf8(recentBody)
  const blobs = new Map([
    [oldHash, oldBody],
    [recentHash, recentBody],
  ])
  const path: ChatTurn[] = [
    {
      id: NodeId.make(0),
      parent: null,
      input: {
        text: "first",
        attachments: [
          {
            name: "old.txt",
            mediaType: "text/plain",
            hash: oldHash,
            byteLen: oldBody.length,
            preview: oldBody.slice(0, 160),
          },
        ],
      },
      status: "generated",
      steps: [{ parts: [{ type: "text", text: "noted old" }] }],
    },
    {
      id: NodeId.make(1),
      parent: NodeId.make(0),
      input: {
        text: "second",
        attachments: [
          {
            name: "recent.txt",
            mediaType: "text/plain",
            hash: recentHash,
            byteLen: recentBody.length,
            preview: recentBody,
          },
        ],
      },
      status: "generated",
      steps: [{ parts: [{ type: "text", text: "noted recent" }] }],
    },
  ]
  const req = chatRequest({
    format: "anthropic",
    ceiling: null,
    path,
    input: { text: "third" },
    readAttachment: (h) => blobs.get(h),
    run: {
      provider: ProviderId.make("p"),
      model: ModelId.make("m"),
      mode: "agent",
      hasSystemPrompt: false,
      windowCeiling: null,
    },
  })
  const textOf = (c: unknown) => (typeof c === "string" ? c : JSON.stringify(c))
  const firstUser = textOf(req.messages[0].content)
  const secondUser = textOf(req.messages[2].content)
  assert.match(firstUser, /omitted="true"/)
  assert.match(firstUser, /read_with="read_output"/)
  assert.ok(firstUser.includes(oldHash))
  assert.ok(!firstUser.includes(oldBody))
  assert.ok(secondUser.includes(recentBody))
  assert.ok(!secondUser.includes('omitted="true"'))
})

test("an attachment alone reaches narration, record and theater once, stores as CAS header, and stays out of spoken history", async () => {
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
  const session = makeSession({ card: chat, rows: () => recordingPlayer, model: () => model })
  const send = (line: TurnInput) =>
    Effect.runPromise(Stream.runDrain(session.perform({ kind: "advance", input: line })))
  await send(input)
  assert.equal(requests.length, 3)
  for (const body of requests) assert.equal(body.split(attachment.text!).length, 2)
  const storedAtt = session.log.nodes.get(session.log.head!)?.input.attachments?.[0]
  assert.equal(storedAtt?.text, undefined)
  assert.equal(storedAtt?.hash, hashUtf8(attachment.text!))
  assert.equal(storedAtt?.preview, attachment.text)
  assert.doesNotMatch(JSON.stringify(projectModelTranscript([...session.log.nodes.values()])), /secret-雪/)
  requests.length = 0
  await send({ text: "Again" })
  assert.doesNotMatch(requests.join(""), /secret-雪|reference_attachments/)
})
