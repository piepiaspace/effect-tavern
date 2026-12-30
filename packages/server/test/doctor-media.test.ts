import { test } from "vite-plus/test"
// `tavern doctor`'s check of cards' own files (#265): the pool on disk against the library's pointers.
import assert from "node:assert/strict"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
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

test("doctor: says who each stored file is kept for, and what to do where a turn's own is lost", () =>
  withTempDir("tavern-doctor-made-", async (dir) => {
    const file = join(dir, "tavern.db")
    const data = open(file)
    const story = data.stories.create(CardId.make("ferry"))
    const chat = data.chats.create({}, { input: { text: "draw" }, status: "generated", steps: [] }).chat.id
    const db = new Database(file)
    const pool = join(dir, "cas", "sha256")
    const held = (n: string, table?: "node_media" | "legacy_node_media", at: StoryId = story) => {
      const hash = n.repeat(64)
      mkdirSync(join(pool, hash.slice(0, 2)), { recursive: true })
      writeFileSync(join(pool, hash.slice(0, 2), hash), "it")
      if (!table) return data.media.stage("run", at, { hash, ext: "png", mime: "image/png", bytes: 2 })
      db.query("insert into media_blob values (?,'png','image/png',2,1)").run(hash)
      db.query(`insert into ${table}(story,node,hash) values (?,0,?)`).run(at, hash)
    }
    try {
      db.query("insert into node(story,id,json) values (?,0,'{}')").run(story)
      held("a", "node_media")
      held("b", "node_media", chat)
      held("c", "legacy_node_media")
      held("d")
      const fine = mediaCheck(dir, "en")!
      assert.equal(fine.mark, "ok")
      assert.match(fine.facts!, /cards=0 stories=1 chats=1 legacy=1 running=1 blobs=4 files=4 missing=0 orphans=0/)
      rmSync(join(pool, "cc", "c".repeat(64)))
      const lost = mediaCheck(dir, "en")!
      assert.equal(lost.mark, "fail")
      assert.match(lost.facts!, /missing c{64} \(legacy\)/)
      assert.doesNotMatch(lost.next!, /install/i)
    } finally {
      db.close()
      data.close()
    }
  }))
