import { test } from "vite-plus/test"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { attachmentsListOp, attachmentsReadOp } from "../src/catalog/attachments.ts"
import { cardsUnrollOp } from "../src/catalog/cards.ts"
import { NodeId, ObjectId } from "../src/ids.ts"
import { hashUtf8 } from "../src/storage.ts"

test("attachment catalog operations and cards.unroll read only the host's scoped attachment port", async () => {
  const text = JSON.stringify({ spec: "chara_card_v2", data: { name: "旅人", first_mes: "你好" } })
  const hash = ObjectId.make(hashUtf8(text))
  const ctx = {
    surface: "codemode" as const,
    ports: {
      attachments: {
        list: () =>
          Effect.succeed([
            {
              hash,
              name: "card.json",
              mediaType: "application/json",
              bytes: new TextEncoder().encode(text).length,
              preview: text.slice(0, 40),
              node: NodeId.make(0),
              turn: 0,
            },
          ]),
        read: (asked: ObjectId) => Effect.succeed(asked === hash ? text : undefined),
      },
    },
  }
  const listed = await Effect.runPromise(attachmentsListOp.run({}, ctx))
  assert.equal(listed.attachments[0].hash, hash)
  const read = await Effect.runPromise(attachmentsReadOp.run({ hash, offset: 0, maxBytes: 1000 }, ctx))
  assert.equal(JSON.parse(read.text).data.name, "旅人")
  assert.equal(read.length, new TextEncoder().encode(text).length)
  assert.equal(read.name, "card.json")
  const unrolled = await Effect.runPromise(cardsUnrollOp.run({ hash, paths: ["/data/first_mes"] }, ctx))
  assert.equal("text" in unrolled.blocks[0] ? unrolled.blocks[0].text : undefined, "你好")
  const outline = await Effect.runPromise(cardsUnrollOp.run({ hash }, ctx))
  assert.ok(!("text" in outline.blocks[0]))
  await assert.rejects(Effect.runPromise(cardsUnrollOp.run({}, ctx)))
  await assert.rejects(Effect.runPromise(cardsUnrollOp.run({ hash, card: {} }, ctx)))
  await assert.rejects(Effect.runPromise(attachmentsReadOp.run({ hash: ObjectId.make("1".repeat(64)) }, ctx)))
})
