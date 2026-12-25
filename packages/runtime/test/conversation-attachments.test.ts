// The conversation's attachments as an Agent reaches them: attachments.list and attachments.read, a card unrolled out of
// one (src/catalog/{attachments,cards}.ts), and what a line sends of them now and when it goes back (src/chat-request.ts).
import { it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import assert from "node:assert/strict"
import { storedInput } from "../src/attachment-cas.ts"
import type { CapabilityError } from "../src/capabilities/env.ts"
import { attachmentsListOp, attachmentsReadOp } from "../src/catalog/attachments.ts"
import { cardsUnrollOp } from "../src/catalog/cards.ts"
import type { OpContext } from "../src/catalog/op.ts"
import type { ChatInput, ChatTurn } from "../src/chat.ts"
import { chatRequest } from "../src/chat-request.ts"
import { ModelId, NodeId, ObjectId, ProviderId } from "../src/ids.ts"
import { MAX_AGENT_LINE_ATTACHMENT_BYTES, utf8Bytes, type TextAttachment } from "../src/prompt-input.ts"
import { hashUtf8 } from "../src/storage.ts"

const holding = (...texts: readonly string[]): OpContext => {
  const held = new Map(texts.map((text) => [hashUtf8(text), text]))
  return {
    surface: "codemode",
    ports: {
      attachments: {
        list: () =>
          Effect.succeed(
            [...held].map(([hash, text], turn) => ({
              hash,
              name: `${turn}.txt`,
              mediaType: "text/plain",
              bytes: utf8Bytes(text),
              preview: text.slice(0, 40),
              node: turn,
              turn,
            })),
          ),
        read: (hash) => Effect.succeed(held.get(hash)),
      },
    },
  }
}
const card = JSON.stringify({ spec: "chara_card_v2", data: { name: "旅人", first_mes: "你好" } })

it.effect("only what the host lends is listed, read and unrolled", () =>
  Effect.gen(function* () {
    const ctx = holding(card)
    const hash = hashUtf8(card)
    const { attachments } = yield* attachmentsListOp.run({}, ctx)
    assert.deepEqual(
      attachments.map((a) => a.hash),
      [hash],
    )
    const whole = yield* attachmentsReadOp.run({ hash }, ctx)
    assert.deepEqual(whole, {
      hash,
      name: "0.txt",
      mediaType: "text/plain",
      text: card,
      offset: 0,
      length: utf8Bytes(card),
    })
    const outline = yield* cardsUnrollOp.run({ hash }, ctx)
    assert.deepEqual(
      outline.blocks.map((b) => [b.sourcePath, "text" in b]),
      [["/data/first_mes", false]],
    )
    const picked = yield* cardsUnrollOp.run({ hash, paths: ["/data/first_mes"] }, ctx)
    assert.deepEqual(
      picked.blocks.map((b) => [b.sourcePath, "text" in b && b.text]),
      [["/data/first_mes", "你好"]],
    )
    const stranger = ObjectId.make("1".repeat(64))
    const refused = [
      yield* Effect.flip(attachmentsReadOp.run({ hash: stranger }, ctx)),
      yield* Effect.flip(cardsUnrollOp.run({ hash: stranger }, ctx)),
      yield* Effect.flip(cardsUnrollOp.run({}, ctx)),
      yield* Effect.flip(cardsUnrollOp.run({ hash, card: {} }, ctx)),
    ]
    assert.deepEqual(new Set(refused.map((e) => e.code)), new Set(["rejected"]))
    const alone = yield* Effect.flip(cardsUnrollOp.run({ hash }, { surface: "mcp", ports: {} }))
    assert.equal(alone.code, "unavailable")
  }),
)

// `Effect.flip` passes on a failure alone: a defect, which would end the whole turn, fails the test.
it.effect("an attachment that is no V2/V3 card is refused, never a defect", () =>
  Effect.gen(function* () {
    const notes = [
      "# 设定\n\n- 雨夜",
      "name: 旅人\n",
      "",
      "[1]",
      "null",
      '"card"',
      "{}",
      '{"spec":"chara_card_v2"',
      "\0",
    ]
    const odd = { spec: "chara_card_v2", data: { character_book: { entries: { "0": { content: "a" } } } } }
    const refused = yield* Effect.forEach([...notes, JSON.stringify(odd)], (text) =>
      Effect.map(Effect.flip(cardsUnrollOp.run({ hash: hashUtf8(text) }, holding(text))), (e) => [text, e] as const),
    )
    for (const [text, e] of refused) {
      assert.deepEqual([e.capability, e.code], ["cards", "rejected"], text)
      assert.match(e.message, /^cards\.unroll: /, text)
    }
  }),
)

const characters = Arbitrary.schema(Schema.Literals(["a", "é", "雨", "🙂", "👩‍🚀", "\uFEFF", "\r\n"]))
const natural = (maximum: number, minimum = 0) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))

it.effect.prop(
  "slices of any size join to the text exactly, each on whole characters and none empty",
  { units: Arbitrary.array(characters, { maxLength: 24 }), maxBytes: natural(16, 1), at: natural(120) },
  ({ units, maxBytes, at }) =>
    Effect.gen(function* () {
      const text = units.join("")
      const [ctx, hash] = [holding(text), hashUtf8(text)]
      const read = (offset: number) => attachmentsReadOp.run({ hash, offset, maxBytes }, ctx)
      const from = (offset: number): Effect.Effect<string, CapabilityError> =>
        Effect.flatMap(read(offset), ({ nextOffset, ...slice }) => {
          assert.ok(slice.offset === offset && !slice.text.includes("\uFFFD"))
          assert.ok(nextOffset === undefined || nextOffset > offset, "every slice goes on")
          assert.ok(utf8Bytes(slice.text) <= Math.max(maxBytes, 4))
          return nextOffset === undefined
            ? Effect.succeed(slice.text)
            : Effect.map(from(nextOffset), (rest) => slice.text + rest)
        })
      const joined = yield* from(0)
      assert.equal(joined, text)
      // an offset inside a character begins at that character
      const slice = yield* read(at)
      const bytes = new TextEncoder().encode(text)
      const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, slice.offset))
      assert.ok(slice.offset <= at && at - slice.offset < (at > bytes.length ? Infinity : 4))
      assert.ok(text.startsWith(before + slice.text))
    }),
)

const run = (mode: "agent" | "playground") => ({
  provider: ProviderId.make("p"),
  model: ModelId.make("m"),
  mode,
  hasSystemPrompt: false,
  windowCeiling: null,
})
const lineOf = (path: readonly ChatTurn[], input: ChatInput, bodies: ReadonlyMap<ObjectId, string>, at: number) => {
  const { messages } = chatRequest({
    format: "anthropic",
    ceiling: null,
    path,
    input,
    readBodies: () => bodies,
    run: run("agent"),
  })
  const { content } = messages.filter((m) => m.role === "user")[at]
  assert.ok(typeof content === "string")
  return content
}

it.prop(
  "an Agent's line goes back as it was sent, and every attachment left out is named by the hash its body is kept under",
  {
    sizes: Arbitrary.array(natural(3 * MAX_AGENT_LINE_ATTACHMENT_BYTES), { minLength: 1, maxLength: 4 }),
    unit: characters,
  },
  ({ sizes, unit }) => {
    const attachments = sizes.map((size, i): TextAttachment => ({
      name: `${i}.txt`,
      mediaType: "text/plain",
      text: `${i}${unit.repeat(Math.floor(size / utf8Bytes(unit)))}`,
      hash: ObjectId.make("0".repeat(64)), // the one it came with, which is not its own
    }))
    const bodies = new Map<ObjectId, string>()
    const input: ChatInput = { text: "读一下", attachments }
    const stored = storedInput(input, bodies)
    const sent = lineOf([], input, bodies, 0)
    const turn: ChatTurn = {
      id: NodeId.make(0),
      parent: null,
      input: stored,
      status: "generated",
      steps: [{ parts: [{ type: "text", text: "好" }] }],
      run: run("agent"),
    }
    assert.equal(lineOf([turn], { text: "继续" }, bodies, 0), sent)
    const omitted = [...sent.matchAll(/hash="([0-9a-f]{64})" omitted="true"/g)].map(([, hash]) => hash)
    assert.ok(omitted.every((hash) => bodies.has(ObjectId.make(hash))))
    const whole = attachments.filter((a) => !omitted.includes(hashUtf8(a.text!)))
    assert.ok(whole.reduce((n, a) => n + utf8Bytes(a.text!), 0) <= MAX_AGENT_LINE_ATTACHMENT_BYTES)
  },
)
