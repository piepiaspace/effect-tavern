import { test } from "vite-plus/test"
// The shipped ferry sample carries every file its catalogs name, each one what its name says (#265).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { validateCard } from "../src/author.ts"
import { bundleAssetPaths, checkMediaBytes } from "../src/media.ts"
import { parseCard } from "../support/yaml.ts"

test("samples/ferry carries every file ferry.yaml names", () => {
  const dir = resolve(import.meta.dirname, "../../../samples/ferry")
  const card = validateCard(parseCard(readFileSync(resolve(dir, "ferry.yaml"), "utf8"))).card!
  const paths = bundleAssetPaths(card.catalogs)
  assert.equal(paths.length, 18)
  for (const p of paths) {
    const checked = checkMediaBytes(p, new Uint8Array(readFileSync(resolve(dir, p))))
    assert.ok(!("error" in checked), p)
  }
})
