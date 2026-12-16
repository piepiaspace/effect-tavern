import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Arbitrary, Effect, Schema } from "effect"
import { deflateSync, zipSync } from "fflate"
import { test } from "vite-plus/test"
import { BundleError, isZip, packCardZip, pickCardFile, textSource, zipSource } from "../src/bundle.ts"

const enc = new TextEncoder()
const CARD = "id: ferry\nname: Ferry\n"
const WEBP = enc.encode("RIFF\0\0\0\0WEBPVP8 ")
const MIB = 1024 * 1024

/** The central directory's records, read independently of the reader under test. */
const central = (zip: Uint8Array) => {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  let eocd = zip.length - 22
  while (v.getUint32(eocd, true) !== 0x06054b50) eocd--
  const out: { name: string; at: number; method: number }[] = []
  for (let i = 0, at = v.getUint32(eocd + 16, true); i < v.getUint16(eocd + 10, true); i++) {
    const n = v.getUint16(at + 28, true)
    out.push({
      name: new TextDecoder().decode(zip.subarray(at + 46, at + 46 + n)),
      at,
      method: v.getUint16(at + 10, true),
    })
    at += 46 + n + v.getUint16(at + 30, true) + v.getUint16(at + 32, true)
  }
  return out
}
/** A copy of the zip with one central-directory field of `name` overwritten. */
const patch = (zip: Uint8Array, name: string, field: number, value: number, width: 2 | 4 = 4) => {
  const out = zip.slice()
  const v = new DataView(out.buffer)
  const at = central(out).find((e) => e.name === name)!.at + field
  if (width === 2) v.setUint16(at, value, true)
  else v.setUint32(at, value, true)
  return out
}
const rejects = (p: Promise<unknown>, reason: BundleError["reason"]) =>
  assert.rejects(p, (e) => e instanceof BundleError && e.reason === reason)

test("pickCardFile prefers the conventional names, then the one YAML file", () => {
  assert.equal(pickCardFile(["a.yaml", "card.json", "card.yml"]), "card.yml")
  assert.equal(pickCardFile(["ferry.YAML", "notes.txt", "sub/card.yaml"]), "ferry.YAML")
  assert.throws(
    () => pickCardFile(["a.yaml", "b.yml"]),
    (e: BundleError) => e.reason === "ambiguous-card",
  )
  assert.throws(
    () => pickCardFile(["a.txt", "sub/card.yaml"]),
    (e: BundleError) => e.reason === "no-card",
  )
})

test("pack → zipSource round trip; assets stored, card deflated, output reproducible", async () => {
  const assets = [
    ["portraits/b.webp", WEBP],
    ["a.webp", WEBP],
  ] as const
  const zip = packCardZip({ cardText: CARD, assets })
  assert.equal(isZip(zip), true)
  assert.deepEqual(zip, packCardZip({ cardText: CARD, assets: [...assets].reverse() }))
  assert.deepEqual(
    central(zip).map(({ name, method }) => [name, method]),
    [
      ["a.webp", 0],
      ["card.yaml", 8],
      ["portraits/b.webp", 0],
    ],
  )
  const src = zipSource(zip)
  assert.deepEqual(await src.readCardText(), { text: CARD, entryPath: "card.yaml" })
  assert.deepEqual(await src.readAsset("portraits/b.webp"), WEBP)
  await rejects(src.readAsset("missing.webp"), "missing-asset")
  await rejects(src.readAsset("../a.webp"), "missing-asset")
  await rejects(src.readAsset("portraits/../a.webp"), "missing-asset")
})

it.effect.prop(
  "any set of assets survives pack and read",
  {
    files: Arbitrary.array(
      Arbitrary.all({
        dir: Arbitrary.schema(Schema.Literals(["", "img/", "img/深/", "a b/"])),
        base: Arbitrary.schema(Schema.Literals(["x", "café", "cafe\u0301", "1", "__proto__", "z"])),
        bytes: Arbitrary.array(Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))), {
          maxLength: 64,
        }),
      }),
      { maxLength: 8 },
    ),
  },
  ({ files }) =>
    Effect.promise(async () => {
      const assets = new Map(files.map((f) => [`${f.dir}${f.base}.webp`.normalize("NFC"), Uint8Array.from(f.bytes)]))
      const src = zipSource(packCardZip({ cardText: CARD, assets }))
      assert.equal((await src.readCardText()).text, CARD)
      for (const [path, bytes] of assets) assert.deepEqual(await src.readAsset(path.normalize("NFD")), bytes)
    }),
)

test("a Finder zip: one top folder, __MACOSX and .DS_Store litter, an NFD name read by its NFC path", async () => {
  const nfd = "cafe\u0301.webp"
  const zip = zipSync({
    "Ferry/": new Uint8Array(),
    "Ferry/card.yaml": enc.encode(CARD),
    "Ferry/.DS_Store": new Uint8Array([0]),
    [`Ferry/media/${nfd}`]: WEBP,
    "__MACOSX/Ferry/._card.yaml": new Uint8Array([1]),
  })
  const src = zipSource(zip)
  assert.deepEqual(await src.readCardText(), { text: CARD, entryPath: "Ferry/card.yaml" })
  assert.deepEqual(await src.readAsset("media/café.webp"), WEBP)
})

test("no card, or more than one", async () => {
  await rejects(
    zipSource(zipSync({ "a.yaml": enc.encode(CARD), "b.yaml": enc.encode(CARD) })).readCardText(),
    "ambiguous-card",
  )
  await rejects(zipSource(zipSync({ "x/card.yaml": enc.encode(CARD), "y.txt": WEBP })).readCardText(), "no-card")
  await rejects(
    zipSource(zipSync({ "x/a.yaml": enc.encode(CARD), "x/b.yml": enc.encode(CARD) })).readCardText(),
    "ambiguous-card",
  )
  await rejects(zipSource(zipSync({ "x/y/card.yaml": enc.encode(CARD) })).readCardText(), "no-card")
})

test("a pasted card has no files to install", async () => {
  const src = textSource(CARD)
  assert.deepEqual(await src.readCardText(), { text: CARD, entryPath: "card.yaml" })
  await assert.rejects(
    src.readAsset("a.webp"),
    (e) =>
      e instanceof BundleError &&
      e.reason === "no-assets" &&
      e.message.includes("a.webp") &&
      e.message.includes(".zip"),
  )
})

test("a bomb stops at the budget while inflating", async () => {
  const zip = zipSync({ "card.yaml": enc.encode(CARD), "bomb.webp": [new Uint8Array(64 * MIB), { level: 9 }] })
  assert.ok(zip.length < MIB / 4)
  const src = zipSource(zip, { maxUncompressedBytes: MIB })
  await src.readCardText()
  await assert.rejects(
    src.readAsset("bomb.webp"),
    (e) => e instanceof BundleError && e.reason === "too-large" && e.path === "bomb.webp",
  )
  // The budget spans every read of the source: small files add up too.
  const many = packCardZip({ cardText: CARD, assets: [["a.webp", new Uint8Array(MIB / 2 + 1)]] })
  const shared = zipSource(many, { maxUncompressedBytes: MIB })
  await shared.readAsset("a.webp")
  await rejects(shared.readAsset("a.webp"), "too-large")
})

test("headers that lie, bad checksums, unsupported entries and truncation are bad zips", async () => {
  const deflated = zipSync({ "card.yaml": enc.encode(CARD), "a.webp": [new Uint8Array(4096), { level: 6 }] })
  await rejects(zipSource(patch(deflated, "a.webp", 24, 100)).readAsset("a.webp"), "bad-zip")
  await rejects(zipSource(patch(deflated, "a.webp", 24, 8192)).readAsset("a.webp"), "bad-zip")
  await rejects(zipSource(patch(deflated, "a.webp", 16, 0xdeadbeef)).readAsset("a.webp"), "bad-zip")
  await rejects(zipSource(patch(deflated, "a.webp", 10, 12, 2)).readCardText(), "bad-zip") // bzip2
  await rejects(zipSource(patch(deflated, "a.webp", 8, 1, 2)).readCardText(), "bad-zip") // encrypted
  for (const cut of [10, 30, deflated.length - 40])
    await rejects(zipSource(deflated.subarray(0, deflated.length - cut)).readCardText(), "bad-zip")
  await rejects(zipSource(new Uint8Array(100)).readCardText(), "bad-zip")
  const bad = zipSync({ "card.yaml": new Uint8Array([0x69, 0x64, 0xff]) })
  await rejects(zipSource(bad).readCardText(), "bad-zip")
  // a deflate stream cut short inside an intact archive
  const store = zipSync({ "card.yaml": [deflateSync(enc.encode(CARD)).subarray(0, 4), { level: 0 }] })
  await rejects(zipSource(patch(store, "card.yaml", 10, 8, 2)).readCardText(), "bad-zip")
})
