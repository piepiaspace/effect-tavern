import { test } from "vite-plus/test"
// A card's own files from the terminal (#265): `card check` and `card bundle` on a card folder, `card install` of a
// folder in-process and through a tavern reached over HTTP (the bytes go as a .zip; the host reads no path here), and
// `card export` writing the .zip back.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { packCardZip, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { scaffold } from "@effect-tavern/runtime/support/author.ts"
import { run as tavern } from "../bin/tavern.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { handle } from "../src/serve.ts"
import { app } from "../src/listener.ts"
import { node } from "../src/wire.ts"

const png = (tail: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tail, tail])
const cardText = (...files: string[]) =>
  Bun.YAML.stringify({
    ...(Bun.YAML.parse(scaffold("ferry", "rp")) as object),
    catalogs: [
      { id: "faces", kind: "image", baseUrl: "faces", items: files.map((f, i) => ({ id: `f${i}`, variants: [f] })) },
    ],
  })
/** A card folder as an author keeps one: the card, its files, and what is not the card's (a draft, Finder's litter). */
const folder = (root: string, name: string, text: string) => {
  const dir = join(root, name)
  mkdirSync(join(dir, "faces"), { recursive: true })
  writeFileSync(join(dir, "card.yaml"), text)
  writeFileSync(join(dir, "faces", "calm.png"), png(1))
  writeFileSync(join(dir, "faces", "draft.psd"), "8BPS")
  writeFileSync(join(dir, ".DS_Store"), "litter")
  return dir
}
/** A .zip holds the card's one file and nothing else of its folder. */
const carries = async (zip: Uint8Array) => {
  const source = zipSource(zip)
  assert.match((await source.readCardText()).text, /^id: ferry$/m)
  assert.deepEqual(await source.readAsset("faces/calm.png"), png(1))
  await assert.rejects(source.readAsset("faces/draft.psd"), /no file/)
}

test("card check, bundle, install and export of a card with files of its own", async () => {
  const root = mkdtempSync(join(tmpdir(), "tavern-card-bundle-"))
  const run = async (...argv: string[]) => {
    let out = ""
    let err = ""
    const code = await tavern(argv, {
      env: { DATA: join(root, "library"), TAVERN_LANG: "en" },
      home: root,
      cwd: root,
      out: { write: (s) => void (out += s) },
      err: { write: (s) => void (err += s) },
    })
    return { code, out, err }
  }
  try {
    const text = cardText("calm.png")
    const good = folder(root, "ferry", text)
    const broken = folder(root, "broken", cardText("calm.png", "gone.png"))

    // check: a folder, and the card file inside it read with the files beside it
    for (const target of ["ferry", "ferry/card.yaml"]) {
      const checked = await run("card", "check", target)
      assert.equal(checked.code, 0, checked.out + checked.err)
    }
    const missing = await run("card", "check", "broken")
    assert.equal(missing.code, 1)
    assert.match(missing.out, /^error bundle-missing-asset catalogs: The card folder has no file faces\/gone\.png$/m)

    // bundle: the card and only the file it names
    const bundled = await run("card", "bundle", "ferry", "-o", "ferry-out.zip")
    assert.equal(bundled.code, 0, bundled.err)
    assert.equal(
      bundled.out,
      "Wrote ferry-out.zip: the card and 1 file, " + Bun.file(join(root, "ferry-out.zip")).size + " bytes\n",
    )
    assert.deepEqual(
      await Bun.file(join(root, "ferry-out.zip")).bytes(),
      packCardZip({ cardText: text, assets: [["faces/calm.png", png(1)]] }),
    )
    assert.equal((await run("card", "bundle", "broken", "-o", "broken.zip")).code, 1)
    assert.ok(!existsSync(join(root, "broken.zip")))

    // install refuses a card whose file is missing with the check's own line, and writes nothing
    const refused = await run("card", "install", "broken")
    assert.equal(refused.code, 1)
    assert.match(
      refused.err,
      /^✗ ferry is not on the shelf: 1 place needs fixing\n {4}catalogs The card folder has no file faces\/gone\.png\n.*tavern card check broken\n/,
    )
    assert.deepEqual(JSON.parse((await run("card", "list", "--json")).out), [])

    // in-process: the folder installs with its file, and exports back as a .zip under the card's id
    assert.deepEqual(JSON.parse((await run("card", "install", good, "--json")).out), { id: "ferry", installed: true })
    const exported = await run("card", "export", "ferry")
    assert.equal(exported.code, 0, exported.err)
    assert.equal(exported.out, "Wrote ferry.zip\n")
    const zip = await Bun.file(join(root, "ferry.zip")).bytes()
    await carries(zip)
    // -o naming a YAML file still gets a .zip: a card with files is never written as text alone
    assert.equal((await run("card", "export", "ferry", "-o", "copy.yaml")).out, "Wrote copy.zip\n")
    await carries(await Bun.file(join(root, "copy.zip")).bytes())
    // a card without files exports as its text, as before
    writeFileSync(join(root, "plain.yaml"), scaffold("plain", "rp"))
    assert.equal((await run("card", "install", "plain.yaml")).code, 0)
    assert.match((await run("card", "export", "plain")).out, /^id: plain$/m)

    // through a tavern reached over HTTP: the folder goes as a .zip's bytes, the zip it exported goes as it is
    const media = memoryMediaCas()
    const lib = library({ data: open(":memory:"), media })
    const server = createServer(node(app(handle(lib), { media, bind: "127.0.0.1", hosts: [], lang: "en" })))
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const over = await run("--server", url, "card", "install", good)
      assert.equal(over.code, 0, over.err)
      assert.equal(over.out, "Installed ferry\n")
      assert.deepEqual(
        lib.cards.media(CardId.make("ferry")).map((m) => m.path),
        ["faces/calm.png"],
      )
      assert.equal(media.size(), 1)
      const replaced = await run("--server", url, "card", "install", "ferry.zip")
      assert.equal(replaced.code, 0, replaced.err)
      const remote = await run("--server", url, "card", "export", "ferry", "-o", "remote.zip")
      assert.equal(remote.code, 0, remote.err)
      assert.deepEqual(await Bun.file(join(root, "remote.zip")).bytes(), zip)
      // a folder missing a file is refused here, before a byte is sent
      const unsent = await run("--server", url, "card", "install", broken)
      assert.equal(unsent.code, 1)
      assert.match(unsent.err, /faces\/gone\.png/)
      assert.equal(media.size(), 1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
