import { test } from "vite-plus/test"
// `tavern doctor`'s check of cards' own files (#265): the pool on disk against the library's pointers.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { packCardZip, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import { mediaCheck } from "../src/cli/doctor-media.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { fsMediaCas } from "../src/media-cas-fs.ts"
import { withTempDir } from "./helpers.ts"

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])
const card = {
  id: "ferry",
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  catalogs: [{ id: "faces", kind: "image", items: [{ id: "calm", variants: ["calm.png"] }] }],
}

test("doctor: no line without card files; ✓ when every pointer has its file; ! for a stray file; ✗ for a lost one", () =>
  withTempDir("tavern-doctor-media-", async (dir) => {
    assert.equal(mediaCheck(dir, "en"), undefined)
    const data = open(join(dir, "tavern.db"))
    const lib = library({ data, media: fsMediaCas(join(dir, "cas")) })
    await lib.cards.installFrom(
      zipSource(packCardZip({ cardText: JSON.stringify(card), assets: [["calm.png", png]] })),
      { via: "file" },
    )
    const [blob] = data.media.blobs()
    data.close()
    assert.equal(mediaCheck(dir, "en")?.mark, "ok")
    const stray = join(dir, "cas", "sha256", "ab")
    mkdirSync(stray, { recursive: true })
    writeFileSync(join(stray, "ab".padEnd(64, "0")), "left by a crash")
    assert.equal(mediaCheck(dir, "zh")?.mark, "warn")
    rmSync(join(dir, "cas", "sha256", blob.hash.slice(0, 2), blob.hash))
    const lost = mediaCheck(dir, "en")!
    assert.equal(lost.mark, "fail")
    assert.match(lost.facts!, new RegExp(`missing ${blob.hash}`))
  }))
