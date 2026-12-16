import { test } from "vite-plus/test"
// The shipped ferry sample carries every file its catalogs name, each one what its name says (#265).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "../src/author.ts"
import { bundleAssetPaths, checkMediaBytes } from "../src/media.ts"
import { parseCard } from "../support/yaml.ts"

test("samples/ferry and ri carry every image and audio file their catalogs name", () => {
  const cases = [
    { dir: resolve(import.meta.dirname, "../../../samples/ferry"), file: "ferry.yaml", images: 6, audio: 2 },
    { dir: resolve(import.meta.dirname, "cards"), file: "ri.yaml", images: 7, audio: 2 },
  ] as const
  for (const c of cases) {
    const card = validateCard(parseCard(readFileSync(resolve(c.dir, c.file), "utf8"))).card!
    const paths = bundleAssetPaths(card.catalogs)
    assert.equal(paths.length, c.images + c.audio, c.file)
    let images = 0
    let audio = 0
    for (const p of paths) {
      const checked = checkMediaBytes(p, new Uint8Array(readFileSync(resolve(c.dir, p))))
      assert.ok(!("error" in checked), `${c.file}: ${p}`)
      if (checked.kind === "image") images++
      else if (checked.kind === "audio") {
        assert.equal(checked.mime, "audio/mpeg", `${c.file}: ${p}`)
        audio++
      }
    }
    assert.equal(images, c.images, `${c.file} images`)
    assert.equal(audio, c.audio, `${c.file} audio`)
  }
})
