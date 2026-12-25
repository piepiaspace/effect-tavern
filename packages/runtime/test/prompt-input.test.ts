import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import { fake, fakeText } from "@effect-tavern/provider"
import { ChatInput } from "../src/chat.ts"
import { chatRequest } from "../src/chat-request.ts"
import { ModelId, ProviderId } from "../src/ids.ts"
import { filled, MAX_ATTACHMENT_BYTES, TurnInput, type TextAttachment } from "../src/prompt-input.ts"
import { AdvanceCommand } from "../src/session-command.ts"
import { makeSession } from "../src/session.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { chat, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const attachment: TextAttachment = { name: '"<旧卡>.yaml', mediaType: "text/yaml", text: "secret-雪 & <START>" }
const input = { text: "", attachments: [attachment] }

test("shared chat and story decoders enforce byte, count and NUL limits before dispatch", () => {
  const exact = "🌧".repeat(MAX_ATTACHMENT_BYTES / 4)
  for (const schema of [ChatInput, TurnInput]) {
    const decode = Schema.decodeUnknownSync(schema)
    const four = Array.from({ length: 4 }, () => ({ ...attachment, text: exact }))
    assert.equal(decode({ text: "", attachments: four }).attachments?.length, 4)
    assert.throws(() => decode({ text: "", attachments: [...four, attachment] }))
    for (const text of [exact + "a", "a\0b"])
      assert.throws(() => decode({ text: "", attachments: [{ ...attachment, text }] }))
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

test("an attachment alone reaches narration, record and theater once and stays out of spoken history", async () => {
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
  for (const body of requests) assert.equal(body.split(attachment.text).length, 2)
  assert.deepEqual(session.log.nodes.get(session.log.head!)?.input, input)
  assert.doesNotMatch(JSON.stringify(projectModelTranscript([...session.log.nodes.values()])), /secret-雪/)
  requests.length = 0
  await send({ text: "Again" })
  assert.doesNotMatch(requests.join(""), /secret-雪|reference_attachments/)
})
