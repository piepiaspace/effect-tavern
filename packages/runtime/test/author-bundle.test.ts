import { test } from "vite-plus/test"
// `card check` and `card bundle` over a card's own files (#265): each file the card names is read and checked by name
// and first bytes, a large PNG is a hint and never rewritten, and a bundle carries the card and only what it names.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unzipSync, zipSync } from "fflate"
import { BundleError, textSource, zipSource, type ReadSource } from "../src/bundle.ts"
import { checkCard, checkSource, LARGE_PNG_BYTES, scaffold } from "../support/author.ts"
import { runCard } from "./command.ts"

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const png = (size = 16) => {
  const b = new Uint8Array(size)
  b.set(PNG)
  return b
}
const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>")
/** The scaffold with one bundle catalog under faces/, naming `files`. */
const cardText = (...files: string[]) =>
  Bun.YAML.stringify({
    ...(Bun.YAML.parse(scaffold("ferry", "rp")) as object),
    catalogs: [
      { id: "faces", kind: "image", baseUrl: "faces", items: files.map((f, i) => ({ id: `f${i}`, variants: [f] })) },
    ],
  })
/** A card folder held in memory: its card text and its files by bundle path. */
const memory = (text: string, files: Record<string, Uint8Array>): ReadSource => ({
  kind: "dir",
  readCardText: async () => ({ text, entryPath: "card.yaml" }),
  readAsset: async (path) => {
    const bytes = files[path]
    if (!bytes) throw new BundleError({ reason: "missing-asset", message: `The card folder has no file ${path}`, path })
    return bytes
  },
})
const errors = (r: Awaited<ReturnType<typeof checkSource>>) =>
  r.report.diagnostics.filter((d) => d.level === "error").map((d) => [d.rule, d.message])

test("a card without files is checked as it always was", async () => {
  const text = scaffold("plain", "rp")
  const checked = await checkSource(textSource(text), "plain.yaml")
  assert.deepEqual(checked.report, checkCard(text))
  assert.deepEqual([checked.text, checked.assets], [text, []])
})

test("each file the card names: missing, not what its name says, or a large PNG", async () => {
  const text = cardText("calm.png", "gone.png", "fake.png", "big.png")
  const big = png(LARGE_PNG_BYTES + 1)
  const checked = await checkSource(
    memory(text, { "faces/calm.png": png(), "faces/fake.png": html, "faces/big.png": big }),
    "ferry",
  )
  assert.deepEqual(errors(checked), [
    ["bad-media-file", "faces/fake.png does not begin like a .png file"],
    ["bundle-missing-asset", "The card folder has no file faces/gone.png"],
  ])
  const hint = checked.report.diagnostics.find((d) => d.rule === "large-png")!
  assert.equal(hint.level, "warn")
  assert.match(hint.message, /^faces\/big\.png is a 2\.0 MB PNG$/)
  assert.match(hint.hint!, /WebP or AVIF/)
  // the large one passes as it is: the same bytes, never re-encoded
  assert.deepEqual(
    checked.assets.map(([p]) => p),
    ["faces/big.png", "faces/calm.png"],
  )
  assert.equal(checked.assets[0][1], big)
  // a pasted card has no folder to read its files from
  assert.deepEqual(
    errors(await checkSource(textSource(cardText("calm.png")), "ferry.yaml")).map(([rule]) => rule),
    ["bundle-no-assets"],
  )
})

test("check and bundle on a .zip as Finder makes one: a top folder, its litter, and files the card never names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "author-bundle-"))
  const run = (...args: string[]) => runCard(args, dir)
  try {
    const text = cardText("calm.png")
    writeFileSync(
      join(dir, "ferry.zip"),
      zipSync({
        "ferry/card.yaml": new TextEncoder().encode(text),
        "ferry/faces/calm.png": png(),
        "ferry/faces/draft.psd": new Uint8Array([0x38, 0x42, 0x50, 0x53]),
        "ferry/notes.txt": new TextEncoder().encode("todo"),
        "ferry/.DS_Store": new Uint8Array(8),
        "__MACOSX/ferry/._card.yaml": new Uint8Array(8),
      }),
    )
    const checked = await run("check", "ferry.zip")
    assert.equal(checked.exitCode, 0, checked.stdout + checked.stderr)
    assert.match(checked.stdout, /narrate document ~\d+ tokens/)

    const bundled = await run("bundle", "ferry.zip", "-o", "out.zip", "--json")
    assert.equal(bundled.exitCode, 0, bundled.stderr)
    assert.deepEqual(JSON.parse(bundled.stdout).files, ["faces/calm.png"])
    const written = await Bun.file(join(dir, "out.zip")).bytes()
    const out = unzipSync(written)
    assert.deepEqual(Object.keys(out).sort(), ["card.yaml", "faces/calm.png"])
    assert.equal(new TextDecoder().decode(out["card.yaml"]), text)
    assert.deepEqual(out["faces/calm.png"], png())
    // the bundle reads back to the same card and files
    const again = await checkSource(zipSource(written), "out.zip")
    assert.deepEqual([errors(again), again.assets.map(([p]) => p)], [[], ["faces/calm.png"]])

    // an HTML page named .png: check names it, bundle writes nothing
    writeFileSync(
      join(dir, "bad.zip"),
      zipSync({ "card.yaml": new TextEncoder().encode(text), "faces/calm.png": html }),
    )
    const bad = await run("check", "bad.zip")
    assert.equal(bad.exitCode, 1)
    assert.match(bad.stdout, /^error bad-media-file catalogs: faces\/calm\.png does not begin like a \.png file$/m)
    const refused = await run("bundle", "bad.zip", "-o", "bad-out.zip")
    assert.equal(refused.exitCode, 1)
    assert.match(refused.stdout, /error bad-media-file/)
    assert.match(refused.stderr, /bad\.zip: 1 error/)
    assert.ok(!existsSync(join(dir, "bad-out.zip")))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
