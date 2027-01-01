import { test } from "vite-plus/test"
// A card's own files through the shelf and its anchor (#265 over #238): installed from a .zip, kept across workshop
// saves, put back by a revert, trimmed by a pin, and gone with the card — pointers and pool bytes in step throughout.
import assert from "node:assert/strict"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { packCardZip, textSource, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { bundleAssetPaths } from "@effect-tavern/runtime/src/media.ts"
import { printCard } from "@effect-tavern/runtime/support/yaml.ts"
import { dock as dockCard, media as mediaCard, mediaDir, writeMedia } from "../../runtime/test/cards/media.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { dirSource } from "../src/read-source-dir.ts"
import { Refused } from "../src/shelf.ts"
import { handle } from "../src/serve.ts"
import { app } from "../src/listener.ts"

const png = (tail: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, tail, tail])
const card = (items: Record<string, string>) => ({
  id: "ferry",
  title: "渡口",
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  catalogs: [
    {
      id: "faces",
      kind: "image",
      baseUrl: "faces",
      items: Object.entries(items).map(([id, file]) => ({ id, variants: [file] })),
    },
  ],
})
const id = CardId.make("ferry")
const settle = () => new Promise((r) => setTimeout(r, 0))

const setup = () => {
  const data = open(":memory:")
  const media = memoryMediaCas()
  const lib = library({ data, media })
  const paths = () => data.media.of(id).map((m) => m.path)
  const anchored = () => lib.checkpoints.get("card", id)
  const mutate = (action: "pin" | "revert") => {
    const { standing, rev } = anchored()
    if (standing.status !== "drifted") throw new Error(`card is ${standing.status}`)
    lib.checkpoints.mutate("card", id, {
      action,
      rev,
      expectedAnchorHash: standing.anchorHash,
      expectedWorkingHash: standing.workingHash,
    })
  }
  const save = (value: unknown) => lib.cards.save(id, value, lib.cards.whole(id).rev)
  return { data, media, lib, paths, mutate, save }
}

const v1 = packCardZip({
  cardText: JSON.stringify(card({ calm: "calm.png", storm: "storm.png" })),
  assets: [
    ["faces/calm.png", png(1)],
    ["faces/storm.png", png(2)],
  ],
})

test("install, save, revert, pin and remove keep a card's files and the pool in step", async () => {
  const { data, media, lib, paths, mutate, save } = setup()
  await lib.cards.installFrom(zipSource(v1), { via: "file" })
  assert.deepEqual(paths(), ["faces/calm.png", "faces/storm.png"])
  assert.equal(media.size(), 2)
  const assets = data.viewRows({ cardId: id, held: [] }).assets!
  assert.match(assets["faces/calm.png"], /^\/__media\/[0-9a-f]{64}\.png$/)

  // the workshop edits words: the files stand, also one the card stops naming, until a pin
  save({ ...lib.cards.whole(id).card, title: "夜渡" })
  save({ ...card({ calm: "calm.png" }), title: "夜渡" })
  assert.deepEqual(paths(), ["faces/calm.png", "faces/storm.png"])
  assert.throws(
    () => save(card({ calm: "calm.png", gale: "gale.png" })),
    (e: { code?: string; diagnostics?: { rule: string }[] }) =>
      e.code === "card-invalid" && e.diagnostics?.[0]?.rule === "bundle-missing-asset",
  )

  assert.throws(
    () => lib.cards.catalogWrite(card({ calm: "calm.png", gale: "gale.png" }), []),
    (e: { code?: string; diagnostics?: { rule: string }[] }) =>
      e.code === "card-invalid" && e.diagnostics?.[0]?.rule === "bundle-missing-asset",
  )

  // a revert brings the anchor's card and its files back
  mutate("revert")
  assert.deepEqual(
    lib.cards.get(id).catalogs?.[0]?.items.map((i) => i.id),
    ["calm", "storm"],
  )
  assert.deepEqual(paths(), ["faces/calm.png", "faces/storm.png"])

  // a pin keeps only what the card names; the rest leaves the pool
  save(card({ calm: "calm.png" }))
  mutate("pin")
  await settle()
  assert.deepEqual(paths(), ["faces/calm.png"])
  assert.equal(media.size(), 1)
  assert.deepEqual(data.media.blobs().length, 1)

  // the export carries the file back, and reads back to the same card
  const exported = await lib.cards.exportFile(id)
  assert.ok(exported.zip)
  const again = zipSource(exported.zip)
  assert.deepEqual(await again.readAsset("faces/calm.png"), png(1))

  lib.cards.remove(id)
  await settle()
  assert.equal(media.size(), 0)
  assert.equal(data.media.blobs().length, 0)
})

test("a reinstall replaces the files and anchors them; a text install of the same card clears them", async () => {
  const { media, lib, paths, mutate } = setup()
  await lib.cards.installFrom(zipSource(v1), { via: "file" })
  const v2 = packCardZip({
    cardText: JSON.stringify(card({ calm: "calm.png" })),
    assets: [["faces/calm.png", png(3)]],
  })
  await lib.cards.installFrom(zipSource(v2), { via: "file" }, { replace: true })
  await settle()
  assert.deepEqual(paths(), ["faces/calm.png"])
  assert.equal(media.size(), 1)
  const milestone = lib.checkpoints.createAnchor("card", id, "with its face", lib.cards.whole(id).rev)
  const plain = { ...card({}), catalogs: [] }
  await lib.cards.installFrom(textSource(JSON.stringify(plain)), { via: "file" }, { replace: true })
  await settle()
  assert.deepEqual(paths(), [])

  // a named anchor holds its files until it is deleted, and puts them back
  assert.equal(media.size(), 1)
  lib.checkpoints.restoreAnchor("card", id, milestone.id, lib.cards.whole(id).rev)
  assert.deepEqual(paths(), ["faces/calm.png"])
  mutate("revert")
  assert.deepEqual(paths(), [])
  lib.checkpoints.deleteAnchor("card", id, milestone.id)
  await settle()
  assert.equal(media.size(), 0)
})

test("what an install refuses: files a text cannot carry, files missing, and files that are not what they say", async () => {
  const { media, lib } = setup()
  const refused = async (p: Promise<unknown>, rule: string) =>
    assert.rejects(p, (e: { code?: string; diagnostics?: { rule: string; message: string }[] }) => {
      assert.equal(e.code, "card-invalid")
      assert.ok(
        e.diagnostics?.some((d) => d.rule === rule),
        JSON.stringify(e.diagnostics),
      )
      return true
    })
  await refused(
    lib.cards.installFrom(textSource(JSON.stringify(card({ calm: "calm.png" }))), { via: "file" }),
    "bundle-no-assets",
  )
  assert.throws(() => lib.cards.install(JSON.stringify(card({ calm: "calm.png" })), { via: "file" }))
  const missing = packCardZip({
    cardText: JSON.stringify(card({ calm: "calm.png", storm: "storm.png" })),
    assets: [["faces/calm.png", png(1)]],
  })
  await refused(lib.cards.installFrom(zipSource(missing), { via: "file" }), "bundle-missing-asset")
  const html = packCardZip({
    cardText: JSON.stringify(card({ calm: "calm.png" })),
    assets: [["faces/calm.png", new TextEncoder().encode("<html><script>alert(1)</script>")]],
  })
  await refused(lib.cards.installFrom(zipSource(html), { via: "file" }), "bad-media-file")
  assert.equal(lib.cards.has("ferry"), false)
  const bomb = zipSource(v1, { maxUncompressedBytes: 4 })
  await assert.rejects(lib.cards.installFrom(bomb, { via: "file" }), (e: { code?: string }) => e.code === "too-large")
  assert.ok(media.size() <= 1)
})

test("over the wire: a .zip upload, the card's files by hash with ranges, and the export a .zip again", async () => {
  const { lib, media } = setup()
  const wire = app(handle(lib), { media, bind: "127.0.0.1", hosts: [], lang: "en" })
  const up = await wire(new Request("http://localhost/api/cards", { method: "POST", body: v1.slice().buffer }))
  assert.equal(up.status, 200)
  const view = (await (await wire(new Request("http://localhost/api/cards/ferry"))).json()) as {
    assets: Record<string, string>
  }
  const url = view.assets["faces/storm.png"]
  const whole = await wire(new Request(`http://localhost${url}`))
  assert.equal(whole.status, 200)
  assert.equal(whole.headers.get("content-type"), "image/png")
  assert.equal(whole.headers.get("access-control-allow-origin"), "*")
  assert.deepEqual(new Uint8Array(await whole.arrayBuffer()), png(2))
  const part = await wire(new Request(`http://localhost${url}`, { headers: { range: "bytes=0-3" } }))
  assert.equal(part.status, 206)
  assert.equal(part.headers.get("content-range"), "bytes 0-3/10")
  assert.deepEqual(new Uint8Array(await part.arrayBuffer()), png(2).subarray(0, 4))
  const out = await wire(new Request("http://localhost/api/cards/ferry/export"))
  assert.equal(out.headers.get("content-type"), "application/zip")
  assert.match(out.headers.get("content-disposition")!, /\.zip/)
  const back = zipSource(new Uint8Array(await out.arrayBuffer()))
  assert.deepEqual(await back.readAsset("faces/storm.png"), png(2))
  const yaml = await wire(new Request("http://localhost/api/cards/ferry/export.yaml"))
  assert.match(yaml.headers.get("content-type")!, /yaml/)
})

test("in-flight lease keeps a shared blob alive across concurrent remove + install, and missing blob exports as media-missing", async () => {
  const { lib, media } = setup()
  const sharedBytes = png(7)
  const cardA = packCardZip({
    cardText: JSON.stringify({ ...card({ calm: "calm.png" }), id: CardId.make("card-a") }),
    assets: [["faces/calm.png", sharedBytes]],
  })
  await lib.cards.installFrom(zipSource(cardA), { via: "file" })

  // Install card-b referencing the same blob; pause right after its first asset is read so card-a's removal runs mid-install.
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const baseSource = zipSource(
    packCardZip({
      cardText: JSON.stringify({ ...card({ calm: "calm.png", storm: "storm.png" }), id: CardId.make("card-b") }),
      assets: [
        ["faces/calm.png", sharedBytes],
        ["faces/storm.png", png(8)],
      ],
    }),
  )
  const slowSource = {
    kind: baseSource.kind,
    readCardText: () => baseSource.readCardText(),
    readAsset: async (path: string) => {
      if (path === "faces/storm.png") {
        entered.resolve()
        await gate.promise
      }
      return baseSource.readAsset(path)
    },
  }
  const installing = lib.cards.installFrom(slowSource, { via: "file" })
  await entered.promise
  // Removing card-a triggers SQLite media GC for sharedBytes, which MUST NOT unlink while card-b holds a lease.
  lib.cards.remove(CardId.make("card-a"))
  await Promise.resolve()
  gate.resolve()
  await installing
  // card-b committed and its shared blob is still readable and exportable!
  const exported = await lib.cards.exportFile(CardId.make("card-b"))
  assert.ok(exported.zip)
  assert.deepEqual(await zipSource(exported.zip).readAsset("faces/calm.png"), sharedBytes)

  // If a blob disappears from disk/pool, exportFile refuses with `media-missing` (status 500), never `no-card`.
  const h = lib.cards.media(CardId.make("card-b"))[0].hash
  await media.deleteMany([h as never])
  await assert.rejects(
    lib.cards.exportFile(CardId.make("card-b")),
    (e: unknown) => e instanceof Refused && e.code === "media-missing" && e.status === 500,
  )
})

test("a card folder installs, serves its MP3s with 206 ranges, and comes back whole from the .zip export", async () => {
  const { data, media, lib } = setup()
  const wire = app(handle(lib), { media, bind: "127.0.0.1", hosts: [], lang: "en" })
  const expectedImages = [
    "figure/base.webp",
    "figure/high.webp",
    "figure/rain.webp",
    "scene/base.webp",
    "scene/high.webp",
    "scene/rain.webp",
  ]
  const expectedAudio = ["audio/clear.mp3", "audio/rain.mp3"]
  const expectedAll = [...expectedImages, ...expectedAudio]
  assert.deepEqual([...bundleAssetPaths(mediaCard.catalogs)].sort(), [...expectedAll].sort())

  const dir = mkdtempSync(join(tmpdir(), "media-card-"))
  const dockDir = mkdtempSync(join(tmpdir(), "dock-card-"))
  try {
    writeMedia(dir)
    await lib.cards.installFrom(dirSource(dir), { via: "file" })
    // Also exercise a two-level nested disk baseUrl ("dock/audio/morning.mp3") through install, 206 range, and .zip export.
    mkdirSync(join(dockDir, "dock", "audio"), { recursive: true })
    cpSync(join(mediaDir, "audio", "clear.mp3"), join(dockDir, "dock", "audio", "morning.mp3"))
    writeFileSync(join(dockDir, "card.yaml"), printCard(dockCard))
    await lib.cards.installFrom(dirSource(dockDir), { via: "file" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(dockDir, { recursive: true, force: true })
  }
  assert.equal(data.media.of(mediaCard.id).length, expectedAll.length)
  const assets = data.viewRows({ cardId: mediaCard.id, held: [] }).assets!
  const exported = await wire(new Request(`http://localhost/api/cards/${mediaCard.id}/export`))
  assert.equal(exported.status, 200)
  const exportedZip = zipSource(new Uint8Array(await exported.arrayBuffer()))

  for (const rel of expectedAll) {
    const disk = new Uint8Array(readFileSync(join(mediaDir, rel)))
    assert.deepEqual(await exportedZip.readAsset(rel), disk, rel)
  }

  const checkMp3Range = async (url: string, disk: Uint8Array, label: string) => {
    assert.match(url, /^\/__media\/[0-9a-f]{64}\.mp3$/, label)
    const full = await wire(new Request(`http://localhost${url}`))
    assert.equal(full.status, 200, label)
    assert.equal(full.headers.get("content-type"), "audio/mpeg", label)
    assert.equal(full.headers.get("accept-ranges"), "bytes", label)
    assert.deepEqual(new Uint8Array(await full.arrayBuffer()), disk, label)

    // a range is a part of the file, not the whole of it
    assert.ok(disk.byteLength >= 2048, label)
    const partial = await wire(new Request(`http://localhost${url}`, { headers: { Range: "bytes=0-1023" } }))
    assert.equal(partial.status, 206, label)
    assert.equal(partial.headers.get("content-range"), `bytes 0-1023/${disk.byteLength}`, label)
    assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), disk.subarray(0, 1024), label)
  }

  for (const rel of expectedAudio) {
    const disk = new Uint8Array(readFileSync(join(mediaDir, rel)))
    await checkMp3Range(assets[rel], disk, rel)
  }

  const dockAssets = data.viewRows({ cardId: dockCard.id, held: [] }).assets!
  const dockMp3 = new Uint8Array(readFileSync(join(mediaDir, "audio", "clear.mp3")))
  await checkMp3Range(dockAssets["dock/audio/morning.mp3"], dockMp3, "dock/audio/morning.mp3")
  const dockExported = await wire(new Request(`http://localhost/api/cards/${dockCard.id}/export`))
  assert.equal(dockExported.status, 200)
  assert.deepEqual(
    await zipSource(new Uint8Array(await dockExported.arrayBuffer())).readAsset("dock/audio/morning.mp3"),
    dockMp3,
  )
})
