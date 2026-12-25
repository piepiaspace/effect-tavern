import { it } from "@effect/vitest"
import { Arbitrary, Schema } from "effect"
import assert from "node:assert/strict"
import { examples as unrollExamples, parseCard, unroll } from "../src/unroll.ts"

const examples = Arbitrary.array(Arbitrary.schema(Schema.Literals(["雨", "雪", "A", "🙂"])), {
  minLength: 1,
  maxLength: 12,
})
it.prop("unroll paths preserve original entry indices and report UTF-8 lengths", { words: examples }, ({ words }) => {
  const entries = words.map((text, index) => ({
    comment: `entry-${index}`,
    content: text,
    insertion_order: words.length - index,
  }))
  const card = { spec: "chara_card_v2", data: { name: "角色", character_book: { entries } } }
  const result = unroll(card)
  for (const block of result.blocks.filter((item) => item.kind === "entry")) {
    const index = Number(block.sourcePath.split("/").at(-1))
    assert.equal(block.text, entries[index].content)
    assert.equal(block.chars, block.text.length)
    assert.equal(block.bytes, new TextEncoder().encode(block.text).length)
  }
})

const pngWithCard = (json: string) => {
  const encoded = new TextEncoder().encode(json)
  const binary = Array.from(encoded, (byte) => String.fromCharCode(byte)).join("")
  const payload = new TextEncoder().encode(`ccv3\0${btoa(binary)}`)
  const chunk = new Uint8Array(12 + payload.length)
  const view = new DataView(chunk.buffer)
  view.setUint32(0, payload.length)
  chunk.set(new TextEncoder().encode("tEXt"), 4)
  chunk.set(payload, 8)
  const end = new Uint8Array(12)
  new DataView(end.buffer).setUint32(0, 0)
  end.set(new TextEncoder().encode("IEND"), 4)
  const prefix = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const all = new Uint8Array(prefix.length + chunk.length + end.length)
  all.set(prefix)
  all.set(chunk, prefix.length)
  all.set(end, prefix.length + chunk.length)
  return all
}

it("parses UTF-8 PNG card payloads and rejects truncated chunks", () => {
  const card = { spec: "chara_card_v3", data: { name: "猫🙂", first_mes: "你好" } }
  assert.deepEqual(parseCard(pngWithCard(JSON.stringify(card))), card)
  assert.throws(() => parseCard(pngWithCard(JSON.stringify(card)).slice(0, 20)), /malformed PNG chunk length/)
})

it("parses macro speaker prefixes without expanding them", () => {
  assert.deepEqual(unrollExamples("<START>\n{{user}}: 你好\n{{char}}: 嗨", "User", "猫"), [
    [
      { role: "example_user", text: "你好" },
      { role: "example_assistant", text: "嗨" },
    ],
  ])
})
