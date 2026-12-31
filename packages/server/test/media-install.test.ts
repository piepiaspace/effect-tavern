import { Database } from "bun:sqlite"
import { test } from "vite-plus/test"
// A card's own files through the shelf and its anchor (#265 over #238): installed from a .zip, kept across workshop
// saves, put back by a revert, trimmed by a pin, and gone with the card — pointers and pool bytes in step throughout.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { packCardZip, textSource, zipSource } from "@effect-tavern/runtime/src/bundle.ts"
import { CardId, type ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { hashBytes } from "@effect-tavern/runtime/src/storage.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { dirSource } from "../src/read-source-dir.ts"
import { Refused } from "../src/shelf.ts"
import { handle } from "../src/serve.ts"
import { app } from "../src/listener.ts"
import { batch } from "../src/sqlite-batch.ts"
import { mediaGcCollectSteps, mediaGcFinishStep } from "../src/sqlite-media.ts"
import { withTempDir } from "./helpers.ts"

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

test("real ferry and ri bundles install, serve bundled MP3 BGM with 206 ranges, and roundtrip through .zip export", async () => {
  const { data, media, lib } = setup()
  const wire = app(handle(lib), { media, bind: "127.0.0.1", hosts: [], lang: "en" })
  const cases = [
    {
      id: CardId.make("ferry"),
      dir: resolve(import.meta.dirname, "../../../samples/ferry"),
      file: "ferry.yaml",
      count: 8,
      audio: ["audio/clear-water.mp3", "audio/night-rain.mp3"],
    },
    {
      id: CardId.make("ri"),
      dir: resolve(import.meta.dirname, "../../runtime/test/cards"),
      file: "ri.yaml",
      count: 9,
      audio: ["ri/audio/chapel-sunlight.mp3", "ri/audio/evening-whisper.mp3"],
    },
  ] as const

  for (const c of cases) {
    await lib.cards.installFrom(dirSource(c.dir, c.file), { via: "file" })
    assert.equal(data.media.of(c.id).length, c.count)
    const assets = data.viewRows({ cardId: c.id, held: [] }).assets!
    const exported = await wire(new Request(`http://localhost/api/cards/${c.id}/export`))
    assert.equal(exported.status, 200)
    const exportedZip = zipSource(new Uint8Array(await exported.arrayBuffer()))

    for (const rel of c.audio) {
      const disk = new Uint8Array(readFileSync(resolve(c.dir, rel)))
      const url = assets[rel]
      assert.match(url, /^\/__media\/[0-9a-f]{64}\.mp3$/)

      const full = await wire(new Request(`http://localhost${url}`))
      assert.equal(full.status, 200)
      assert.equal(full.headers.get("content-type"), "audio/mpeg")
      assert.equal(full.headers.get("accept-ranges"), "bytes")
      assert.deepEqual(new Uint8Array(await full.arrayBuffer()), disk)

      const partial = await wire(new Request(`http://localhost${url}`, { headers: { Range: "bytes=0-1023" } }))
      assert.equal(partial.status, 206)
      assert.equal(partial.headers.get("content-range"), `bytes 0-1023/${disk.byteLength}`)
      assert.deepEqual(new Uint8Array(await partial.arrayBuffer()), disk.subarray(0, 1024))

      assert.deepEqual(await exportedZip.readAsset(rel), disk)
    }
  }
})

test("scoped media GC uses SEARCH media_blob (never SCAN media_blob) in EXPLAIN QUERY PLAN", () =>
  withTempDir("media-gc-plan-", (dir) => {
    const file = `${dir}/tavern.db`
    const data = open(file)
    const raw = new Database(file)
    try {
      batch(raw, mediaGcCollectSteps([]))
      const plan = raw.query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${mediaGcFinishStep().sql}`).all()
      const details = plan.map((r) => r.detail)
      assert.ok(
        details.some((d) => /SEARCH media_blob/i.test(d)),
        `expected SEARCH media_blob in query plan, got: ${JSON.stringify(details)}`,
      )
      assert.ok(
        !details.some((d) => /SCAN media_blob/i.test(d)),
        `must not SCAN media_blob in query plan, got: ${JSON.stringify(details)}`,
      )
    } finally {
      raw.close()
      data.close()
    }
  }))

test("candidate-scoped media GC releases unreferenced hashes and keeps shared hashes across all nine write paths", () =>
  withTempDir("media-gc-paths-", async (dir) => {
    const file = `${dir}/tavern.db`
    const data = open(file)
    const raw = new Database(file)
    const media = memoryMediaCas()
    const lib = library({ data, media })

    const stageMedia = async (lease: string, story: ReturnType<typeof data.stories.create>, n: number) => {
      const bytes = png(n)
      const hash = hashBytes(bytes)
      await media.put(hash, bytes)
      data.media.stage(lease, story, { hash, ext: "png", mime: "image/png", bytes: bytes.byteLength })
      return hash
    }

    const assertGone = async (hash: ObjectId, label: string) => {
      await settle()
      assert.equal(data.media.holds(hash), false, `${label}: expected media_blob row deleted`)
      assert.equal(await media.has(hash), false, `${label}: expected CAS bytes deleted`)
    }

    const assertKept = async (hash: ObjectId, label: string) => {
      await settle()
      assert.equal(data.media.holds(hash), true, `${label}: expected media_blob row kept`)
      assert.equal(await media.has(hash), true, `${label}: expected CAS bytes kept`)
    }

    try {
      // Seed a keeper card holding a shared hash across tests
      const sharedCardId = CardId.make("keeper")
      const sharedBytes = png(99)
      const sharedHash = hashBytes(sharedBytes)
      await lib.cards.installFrom(
        zipSource(
          packCardZip({
            cardText: JSON.stringify({ ...card({ calm: "calm.png" }), id: sharedCardId }),
            assets: [["faces/calm.png", sharedBytes]],
          }),
        ),
        { via: "file" },
      )
      await assertKept(sharedHash, "keeper install")

      // 1. stories.del (node_media + media_stage)
      const sDel = data.stories.create(sharedCardId)
      const hStoryNode = await stageMedia("s-del-node", sDel, 10)
      const hStoryStage = await stageMedia("s-del-stage", sDel, 11)
      await stageMedia("s-del-shared", sDel, 99)
      raw.query("insert into node(story, id, parent, json) values (?, 0, null, '{}')").run(sDel)
      raw.query("insert into node_media(story, node, hash) values (?, 0, ?)").run(sDel, hStoryNode)
      raw.query("delete from media_stage where lease='s-del-node'").run()
      data.stories.del(sDel)
      await assertGone(hStoryNode, "stories.del node_media")
      await assertGone(hStoryStage, "stories.del media_stage")
      await assertKept(sharedHash, "stories.del shared")

      // 2. stories.delMany (node_media + media_stage + returning id index)
      const sm1 = data.stories.create(sharedCardId)
      const sm2 = data.stories.create(sharedCardId)
      const smKeep = data.stories.create(sharedCardId)
      const hSm1 = await stageMedia("sm1", sm1, 12)
      const hSm2 = await stageMedia("sm2", sm2, 13)
      const hSmKeep = await stageMedia("sm-keep", smKeep, 14)
      raw.query("insert into node(story, id, parent, json) values (?, 0, null, '{}')").run(sm1)
      raw.query("insert into node_media(story, node, hash) values (?, 0, ?)").run(sm1, hSm1)
      raw.query("delete from media_stage where lease='sm1'").run()
      const deletedStories = data.stories.delMany(sharedCardId, [sm1, sm2])
      assert.deepEqual(deletedStories, [sm1, sm2])
      await assertGone(hSm1, "stories.delMany node_media")
      await assertGone(hSm2, "stories.delMany media_stage")
      await assertKept(hSmKeep, "stories.delMany untouched story")
      await assertKept(sharedHash, "stories.delMany shared")

      // 3. chats.del (node_media + media_stage + returning id index)
      const { chat: cDel } = data.chats.create({}, { input: { text: "hi" }, status: "generated", steps: [] })
      const hChatNode = await stageMedia("c-del-node", cDel.id, 15)
      const hChatStage = await stageMedia("c-del-stage", cDel.id, 16)
      await stageMedia("c-del-shared", cDel.id, 99)
      raw.query("insert into node_media(story, node, hash) values (?, 0, ?)").run(cDel.id, hChatNode)
      raw.query("delete from media_stage where lease='c-del-node'").run()
      assert.equal(data.chats.del(cDel.id), true)
      await assertGone(hChatNode, "chats.del node_media")
      await assertGone(hChatStage, "chats.del media_stage")
      await assertKept(sharedHash, "chats.del shared")

      // 4. chats.delMany (node_media + media_stage + returning id index)
      const { chat: cm1 } = data.chats.create({}, { input: { text: "a" }, status: "generated", steps: [] })
      const { chat: cm2 } = data.chats.create({}, { input: { text: "b" }, status: "generated", steps: [] })
      const hCm1 = await stageMedia("cm1", cm1.id, 17)
      const hCm2 = await stageMedia("cm2", cm2.id, 18)
      raw.query("insert into node_media(story, node, hash) values (?, 0, ?)").run(cm1.id, hCm1)
      raw.query("delete from media_stage where lease='cm1'").run()
      const deletedChats = data.chats.delMany([cm1.id, cm2.id])
      assert.deepEqual(deletedChats, [cm1.id, cm2.id])
      await assertGone(hCm1, "chats.delMany node_media")
      await assertGone(hCm2, "chats.delMany media_stage")
      await assertKept(sharedHash, "chats.delMany shared")

      // 5. logStore.write (amended node dropping media + dropped node + onCommitted updateIdx)
      const { chat: cLog, node: rootNode } = data.chats.create(
        {},
        { input: { text: "draw" }, status: "pending", steps: [] },
      )
      const summaries: number[] = []
      const held = Log.hold(data.chatStore(cLog.id, undefined, (s) => summaries.push(s.updated)))
      const hAmendSolo = await stageMedia("log-amend", cLog.id, 19)
      const hDropSolo = await stageMedia("log-drop", cLog.id, 20)
      await stageMedia("log-shared", cLog.id, 99)
      const makeSteps = (hashes: string[]) => [
        {
          parts: [
            {
              type: "tool-call" as const,
              call: {
                toolCallId: "t1",
                name: "mcp__lab__draw",
                input: {},
                status: "completed" as const,
                media: hashes.map((hash) => ({ hash, ext: "png", mime: "image/png", kind: "image" as const })),
              },
            },
          ],
        },
      ]
      held.commit(Log.amend(held.log, rootNode.id, { steps: makeSteps([hAmendSolo, sharedHash]) }), {
        node: rootNode.id,
        calls: [],
        mediaLease: "log-amend",
      })
      data.media.finish("log-shared")
      const childAdded = Log.add(held.log, {
        parent: rootNode.id,
        input: { text: "more" },
        status: "generated",
        steps: makeSteps([hDropSolo, sharedHash]),
      })
      const childId = childAdded[1].node!.id
      held.commit(childAdded, { node: childId, calls: [], mediaLease: "log-drop" })
      const beforeSummaries = summaries.length
      // Amend root node to drop hAmendSolo and sharedHash
      held.commit(Log.amend(held.log, rootNode.id, { steps: [] }))
      assert.equal(summaries.length, beforeSummaries + 1, "logStore.write amend should fire onCommitted")
      await assertGone(hAmendSolo, "logStore.write amend")
      await assertKept(sharedHash, "logStore.write amend shared")
      // Drop child node holding hDropSolo and sharedHash
      held.commit(Log.drop(held.log, childId))
      assert.equal(summaries.length, beforeSummaries + 2, "logStore.write drop should fire onCommitted")
      await assertGone(hDropSolo, "logStore.write drop")
      await assertKept(sharedHash, "logStore.write drop shared")

      // 6. putMediaSteps (reinstall) + 7. checkpoints.pin + 8. checkpoints.remove + 9. removeCardSteps
      const workCardId = CardId.make("work-card")
      const b1 = png(21)
      const h1 = hashBytes(b1)
      const b2 = png(22)
      const h2 = hashBytes(b2)
      const b3 = png(23)
      const h3 = hashBytes(b3)
      await lib.cards.installFrom(
        zipSource(
          packCardZip({
            cardText: JSON.stringify({ ...card({ calm: "calm.png", storm: "storm.png" }), id: workCardId }),
            assets: [
              ["faces/calm.png", b1],
              ["faces/storm.png", sharedBytes],
            ],
          }),
        ),
        { via: "file" },
      )
      // putMediaSteps via reinstall: replaces h1 with h2 & h3, keeps sharedHash
      await lib.cards.installFrom(
        zipSource(
          packCardZip({
            cardText: JSON.stringify({ ...card({ calm: "calm.png", storm: "storm.png" }), id: workCardId }),
            assets: [
              ["faces/calm.png", b2],
              ["faces/storm.png", b3],
            ],
          }),
        ),
        { via: "file" },
        { replace: true },
      )
      await assertGone(h1, "putMediaSteps reinstall")
      await assertKept(h2, "putMediaSteps reinstall kept h2")
      await assertKept(h3, "putMediaSteps reinstall kept h3")
      await assertKept(sharedHash, "putMediaSteps reinstall shared")

      // Named anchor holding h2 & h3, then pin drops h3 from card & pin anchor
      const anchor = lib.checkpoints.createAnchor("card", workCardId, "snap", lib.cards.whole(workCardId).rev)
      lib.cards.save(workCardId, { ...card({ calm: "calm.png" }), id: workCardId }, lib.cards.whole(workCardId).rev)
      const { standing, rev } = lib.checkpoints.get("card", workCardId)
      if (standing.status !== "drifted") throw new Error("expected drifted")
      lib.checkpoints.mutate("card", workCardId, {
        action: "pin",
        rev,
        expectedAnchorHash: standing.anchorHash,
        expectedWorkingHash: standing.workingHash,
      })
      // h3 is still held by the named anchor
      await assertKept(h3, "checkpoints.pin kept by named anchor")

      // checkpoints.remove releases h3 now that only the named anchor held it, while keeping h2
      lib.checkpoints.deleteAnchor("card", workCardId, anchor.id)
      await assertGone(h3, "checkpoints.remove")
      await assertKept(h2, "checkpoints.remove shared with card")

      // checkpoints.pin releasing a solo hash directly (no named anchor)
      const b4 = png(24)
      const h4 = hashBytes(b4)
      await lib.cards.installFrom(
        zipSource(
          packCardZip({
            cardText: JSON.stringify({ ...card({ calm: "calm.png", storm: "storm.png" }), id: workCardId }),
            assets: [
              ["faces/calm.png", b2],
              ["faces/storm.png", b4],
            ],
          }),
        ),
        { via: "file" },
        { replace: true },
      )
      lib.cards.save(workCardId, { ...card({ calm: "calm.png" }), id: workCardId }, lib.cards.whole(workCardId).rev)
      const st2 = lib.checkpoints.get("card", workCardId)
      if (st2.standing.status !== "drifted") throw new Error("expected drifted")
      lib.checkpoints.mutate("card", workCardId, {
        action: "pin",
        rev: st2.rev,
        expectedAnchorHash: st2.standing.anchorHash,
        expectedWorkingHash: st2.standing.workingHash,
      })
      await assertGone(h4, "checkpoints.pin solo")
      await assertKept(h2, "checkpoints.pin kept")

      // removeCardSteps (card_media + anchor_media + story node_media + story media_stage)
      const workStory = data.stories.create(workCardId)
      const hCardStoryNode = await stageMedia("card-rm-node", workStory, 25)
      const hCardStoryStage = await stageMedia("card-rm-stage", workStory, 26)
      raw.query("insert into node(story, id, parent, json) values (?, 0, null, '{}')").run(workStory)
      raw.query("insert into node_media(story, node, hash) values (?, 0, ?)").run(workStory, hCardStoryNode)
      raw.query("delete from media_stage where lease='card-rm-node'").run()
      lib.cards.remove(workCardId)
      await assertGone(h2, "removeCardSteps card_media")
      await assertGone(hCardStoryNode, "removeCardSteps story node_media")
      await assertGone(hCardStoryStage, "removeCardSteps story media_stage")
      await assertKept(sharedHash, "removeCardSteps shared")

      // 10. media.finish & 11. media.sweep
      const hFinishSolo = await stageMedia("finish-solo", smKeep, 27)
      await stageMedia("finish-solo", smKeep, 99)
      data.media.finish("finish-solo")
      await assertGone(hFinishSolo, "media.finish solo")
      await assertKept(sharedHash, "media.finish shared")

      const hSweepSolo = await stageMedia("sweep-expired", smKeep, 28)
      await stageMedia("sweep-expired", smKeep, 99)
      const hSweepLive = await stageMedia("sweep-live", smKeep, 29)
      raw.query("update media_stage set expires_at=0 where lease='sweep-expired'").run()
      data.media.sweep()
      await assertGone(hSweepSolo, "media.sweep expired solo")
      await assertKept(sharedHash, "media.sweep expired shared")
      await assertKept(hSweepLive, "media.sweep unexpired lease")
    } finally {
      raw.close()
      data.close()
    }
  }))
