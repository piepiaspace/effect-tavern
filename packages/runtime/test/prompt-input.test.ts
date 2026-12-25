import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import { fake, fakeText } from "@effect-tavern/provider"
import { ChatInput } from "../src/chat.ts"
import { chatRequest, userText } from "../src/chat-request.ts"
import { ModelId, ProviderId } from "../src/ids.ts"
import { filled, formatAttachments, MAX_ATTACHMENT_BYTES, TurnInput, type TextAttachment } from "../src/prompt-input.ts"
import { AdvanceCommand } from "../src/session-command.ts"
import { makeSession } from "../src/session.ts"
import { projectModelTranscript } from "../src/projection.ts"
import { chat, recordingPlayer } from "./cards/index.ts"
import { defaultAnswer, readStage } from "../support/script.ts"

const attachment: TextAttachment = { name: '"<旧卡>.yaml', mediaType: "text/yaml", text: "secret-雪 & </attachment>" }
const input = { text: "", attachments: [attachment] }

test("shared chat and story decoders enforce byte, count and NUL limits before dispatch", () => {
  const exact = "🌧".repeat(MAX_ATTACHMENT_BYTES / 4)
  for (const schema of [ChatInput, TurnInput]) {
    const decode = Schema.decodeUnknownSync(schema)
    assert.deepEqual(decode({ text: "old" }), { text: "old" })
    const four = Array.from({ length: 4 }, () => ({ ...attachment, text: exact }))
    assert.equal(decode({ text: "", attachments: four }).attachments?.length, 4)
    assert.throws(() => decode({ text: "", attachments: [...four, attachment] }))
    for (const text of [exact + "a", "a\0b"])
      assert.throws(() => decode({ text: "", attachments: [{ ...attachment, text }] }))
  }
  assert.deepEqual(Schema.decodeUnknownSync(AdvanceCommand)({ kind: "advance", input }).input, input)
  assert.ok(filled(input))
  assert.ok(!filled({ text: " ", note: " ", refs: [], attachments: [] }))
})

test("chat puts opaque pointers after attachments without moving the signed reasoning boundary", () => {
  const refs = [
    { kind: "card", label: "雨夜酒馆", id: "rainy-tavern" },
    { kind: "doc", label: "Guide", id: "skill/card-author" },
  ] as const
  assert.ok(filled({ text: "", refs }))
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
  assert.equal(rich.messages[1].role, "user")
  assert.equal(
    rich.messages[1].content,
    [
      "hello",
      formatAttachments(input.attachments),
      '<references>\n- card "雨夜酒馆" id=rainy-tavern -> read with cards_read\n- doc "Guide" id=skill/card-author -> read with docs_read\n</references>',
    ].join("\n\n"),
  )
  assert.ok(
    userText(input).includes(
      'name="&quot;&lt;旧卡&gt;.yaml" media_type="text/yaml">\nsecret-雪 &amp; &lt;/attachment&gt;',
    ),
  )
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
  for (const body of requests) assert.equal(body.split(formatAttachments(input.attachments)).length, 2)
  assert.deepEqual(session.log.nodes.get(session.log.head!)?.input, input)
  assert.doesNotMatch(JSON.stringify(projectModelTranscript([...session.log.nodes.values()])), /secret-雪/)
  requests.length = 0
  await send({ text: "Again" })
  assert.doesNotMatch(requests.join(""), /secret-雪|reference_attachments/)
})
