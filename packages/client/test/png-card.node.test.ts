// The character card inside a picture (runtime unroll.ts `pngCard`), and what a line makes of the picture (src/text-attachments.ts).
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { MAX_TURN_ATTACHMENT_BYTES } from "@effect-tavern/runtime/src/prompt-input.ts"
import { pngCard } from "@effect-tavern/runtime/src/unroll.ts"
import { isForeign, MAX_PICTURE_BYTES, readTextFile, refusalOf } from "../src/text-attachments.ts"
import { cardText, joinBytes, pngChunk, pngOf, tEXt } from "./png.ts"

const V3 = { spec: "chara_card_v3", spec_version: "3.0", data: { name: "雨夜渡口", first_mes: "「上船吧。」🌧" } }
const V2 = { spec: "chara_card_v2", spec_version: "2.0", data: { name: "旧渡口" } }

test("the card is read whole, ccv3 before chara whichever comes first", () => {
  assert.equal(pngCard(pngOf(tEXt("chara", cardText(V2)))), JSON.stringify(V2))
  assert.equal(pngCard(pngOf(tEXt("chara", cardText(V2)), tEXt("ccv3", cardText(V3)))), JSON.stringify(V3))
  assert.equal(pngCard(pngOf(tEXt("ccv3", cardText(V3)), tEXt("chara", cardText(V2)))), JSON.stringify(V3))
  const wide = new TextEncoder().encode(`ccv3\0\0\0zh\0卡\0${cardText(V3)}`)
  assert.equal(pngCard(pngOf(pngChunk("iTXt", wide))), JSON.stringify(V3), "an uncompressed iTXt too")
})

test("a picture with no card that can be read has none", () => {
  assert.equal(pngCard(pngOf(tEXt("Software", "lantern"))), undefined)
  assert.equal(pngCard(pngOf(tEXt("ccv3", "not base64!"))), undefined)
  assert.equal(pngCard(pngOf(tEXt("ccv3", btoa("\xff\xfe{}")))), undefined, "not UTF-8")
  assert.equal(pngCard(pngOf(tEXt("ccv3", cardText([V3])))), undefined, "JSON, but no object")
  assert.equal(pngCard(new TextEncoder().encode(JSON.stringify(V3))), undefined, "no PNG at all")
  assert.equal(
    pngCard(pngOf(tEXt("ccv3", "broken!"), tEXt("chara", cardText(V2)))),
    JSON.stringify(V2),
    "a ccv3 that cannot be read leaves the chara beside it",
  )
})

test("a picture cut short anywhere is read as far as it goes and never throws", () => {
  const whole = pngOf(tEXt("ccv3", cardText(V3)))
  const read = Array.from({ length: whole.length + 1 }, (_, n) => pngCard(whole.slice(0, n)))
  const first = read.findIndex((json) => json !== undefined)
  assert.ok(first > 0 && read.slice(first).every((json) => json === JSON.stringify(V3)))
  const lying = pngOf(tEXt("ccv3", cardText(V3)))
  new DataView(lying.buffer).setUint32(8, 0xffffffff) // a head that says it is longer than the file
  assert.equal(pngCard(lying), undefined)
})

test("a picture goes with the line as its card's JSON, weighed by that and not by its pixels", async () => {
  const heavy = joinBytes([
    pngOf().slice(0, 33),
    pngChunk("IDAT", new Uint8Array(MAX_TURN_ATTACHMENT_BYTES + 1)),
    tEXt("ccv3", cardText(V3)),
    pngChunk("IEND", new Uint8Array(0)),
  ])
  const file = new File([heavy], "渡口.PNG", { type: "image/png" })
  assert.equal(refusalOf(file, []), null)
  // a picture past any card's art is refused by its size, unread
  const sized = (size: number) => refusalOf(Object.defineProperty(new File([], "a.png"), "size", { value: size }), [])
  assert.deepEqual([sized(MAX_PICTURE_BYTES), sized(MAX_PICTURE_BYTES + 1)], [null, "composer.fileTooLarge"])
  assert.deepEqual(await readTextFile(file), {
    name: "渡口.json",
    mediaType: "application/json",
    text: JSON.stringify(V3),
  })
  assert.deepEqual(await readTextFile(new File([pngOf()], "photo.png")), { refused: "composer.fileNoCard" })
})

test("only a type that can be none of the line's files is foreign while it is dragged", () => {
  for (const type of ["", "application/octet-stream", "text/markdown", "application/x-yaml", "image/png"])
    assert.equal(isForeign(type), false, type)
  for (const type of ["image/jpeg", "video/mp4", "application/pdf"]) assert.equal(isForeign(type), true, type)
})
