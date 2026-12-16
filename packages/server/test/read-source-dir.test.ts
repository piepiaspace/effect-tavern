// Local card sources: a folder read stays inside its root (no .., no symlink out), finds an NFD name on disk by the NFC
// path a card names, and picks its card file or says why it cannot; sourceForPath opens a folder, a card file with the
// folder around it, and a .zip.
import { afterAll, describe, expect, test } from "vite-plus/test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BundleError, packCardZip } from "@effect-tavern/runtime/src/bundle.ts"
import { dirSource, sourceForPath } from "../src/read-source-dir.ts"

const base = mkdtempSync(join(tmpdir(), "tavern-source-"))
afterAll(() => rmSync(base, { recursive: true, force: true }))
let n = 0
const folder = (files: Record<string, string | Uint8Array>) => {
  const dir = join(base, `card-${++n}`)
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true })
    writeFileSync(join(dir, path), body)
  }
  mkdirSync(dir, { recursive: true })
  return dir
}
const png = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3)
const reason = (p: Promise<unknown>) =>
  p.then(
    () => "resolved",
    (e) => (e instanceof BundleError ? e.reason : String(e)),
  )

describe("dirSource", () => {
  test("reads the card and its assets", async () => {
    const dir = folder({ "card.yaml": "name: x\n", "art/a.png": png })
    const src = dirSource(dir)
    expect(src.kind).toBe("dir")
    expect(await src.readCardText()).toEqual({ text: "name: x\n", entryPath: "card.yaml" })
    expect(await src.readAsset("art/a.png")).toEqual(png)
    expect(await reason(src.readAsset("art/b.png"))).toBe("missing-asset")
    expect(await reason(src.readAsset("art"))).toBe("missing-asset")
  })

  test(".. and absolute paths are refused", async () => {
    const dir = folder({ "card.yaml": "x", "a.png": png })
    writeFileSync(join(base, "outside.png"), png)
    const src = dirSource(dir)
    expect(await reason(src.readAsset("../outside.png"))).toBe("missing-asset")
    expect(await reason(src.readAsset("art/../a.png"))).toBe("missing-asset")
    expect(await reason(src.readAsset(join(base, "outside.png")))).toBe("missing-asset")
  })

  test("a symlink out of the folder is refused, one inside is followed", async () => {
    const dir = folder({ "card.yaml": "x", "a.png": png })
    writeFileSync(join(base, "secret.png"), png)
    symlinkSync(join(base, "secret.png"), join(dir, "leak.png"))
    symlinkSync(base, join(dir, "up"))
    symlinkSync(join(dir, "a.png"), join(dir, "alias.png"))
    const src = dirSource(dir)
    await expect(src.readAsset("leak.png")).rejects.toThrow(/leaves the card folder/)
    expect(await reason(src.readAsset("up/secret.png"))).toBe("missing-asset")
    expect(await src.readAsset("alias.png")).toEqual(png)
  })

  test("an NFD name on disk is found by its NFC path", async () => {
    const nfd = "café".normalize("NFD")
    const dir = folder({ "card.yaml": "x", [`${nfd}/${nfd}.png`]: png })
    expect(await dirSource(dir).readAsset("café/café.png".normalize("NFC"))).toEqual(png)
  })

  test("card file picking", async () => {
    const one = folder({ "hero.yaml": "a", "notes.txt": "b" })
    expect((await dirSource(one).readCardText()).entryPath).toBe("hero.yaml")
    const conventional = folder({ "card.yml": "c", "extra.yaml": "d" })
    expect((await dirSource(conventional).readCardText()).text).toBe("c")
    const ambiguous = folder({ "a.yaml": "a", "b.yml": "b" })
    expect(await reason(dirSource(ambiguous).readCardText())).toBe("ambiguous-card")
    expect((await dirSource(ambiguous, "b.yml").readCardText()).text).toBe("b")
    expect(await reason(dirSource(folder({ "x.png": png })).readCardText())).toBe("no-card")
    expect(await reason(dirSource(one, "gone.yaml").readCardText())).toBe("no-card")
  })
})

describe("sourceForPath", () => {
  test("a folder", async () => {
    const dir = folder({ "card.yaml": "name: d\n", "a.png": png })
    const src = await sourceForPath(dir)
    expect(src.kind).toBe("dir")
    expect(await src.readAsset("a.png")).toEqual(png)
  })

  test("a card file reads the folder around it", async () => {
    const dir = folder({ "one.yaml": "name: one\n", "two.yaml": "name: two\n", "img/a.png": png })
    const src = await sourceForPath(join(dir, "two.yaml"))
    expect(await src.readCardText()).toEqual({ text: "name: two\n", entryPath: "two.yaml" })
    expect(await src.readAsset("img/a.png")).toEqual(png)
  })

  test("a .zip, by name or by its first bytes", async () => {
    const zip = packCardZip({ cardText: "name: z\n", assets: [["img/a.png", png]] })
    const dir = folder({ "card.zip": zip, "bundle.bin": zip })
    for (const file of ["card.zip", "bundle.bin"]) {
      const src = await sourceForPath(join(dir, file))
      expect(src.kind).toBe("zip")
      expect((await src.readCardText()).text).toBe("name: z\n")
      expect(await src.readAsset("img/a.png")).toEqual(png)
    }
  })

  test("nothing there", async () => {
    expect(await reason(sourceForPath(join(base, "nope")))).toBe("no-card")
  })
})
