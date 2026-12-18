import { test } from "vite-plus/test"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkpointObject, checkpointValue } from "../src/checkpoint.ts"
import { open } from "../src/data.ts"
// sqlite-story-policy.ts: a library in the shape before it — a story's `dreaming` column, a card's `memory.dreaming`
// — opens with the stage policy as the only switch: the story's switch is its policy, the card's is `pipeline.dream`
// (one the card declares already wins), `memory` goes, and a card's anchor is cut the same way.

const base = { fiction: [], greetings: [{ text: "G" }], lore: [], guard: [] }
const cards: Record<string, Record<string, unknown>> = {
  off: { ...base, id: "off", memory: { dreaming: false } },
  on: { ...base, id: "on", memory: { dreaming: true }, pipeline: { theater: false } },
  both: { ...base, id: "both", memory: { dreaming: false }, pipeline: { dream: true, record: false } },
  empty: { ...base, id: "empty", memory: {} },
  plain: { ...base, id: "plain", pipeline: { polish: false } },
}
const after: Record<string, Record<string, unknown>> = {
  off: { ...base, id: "off", pipeline: { dream: false } },
  on: { ...base, id: "on", pipeline: { theater: false, dream: true } },
  both: { ...base, id: "both", pipeline: { dream: true, record: false } },
  empty: { ...base, id: "empty" },
  plain: cards.plain,
}

test("a library with story.dreaming and card.memory.dreaming opens with the stage policy alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-story-policy-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    const version = db.query("pragma user_version").values()[0][0] as number
    // the old shape: the column back, the policy gone, a step short of now
    db.exec(`alter table story drop column policy; alter table story drop column budget; alter table story add column dreaming integer;
      pragma user_version = ${version - 1}`)
    for (const [id, card] of Object.entries(cards))
      db.query("insert into card(id,title,json,updated) values(?,?,?,1)").run(id, id, JSON.stringify(card))
    // an anchor in the old shape (a pin), and one a card's edit left behind it
    const pinned = checkpointObject(checkpointValue("card", cards.both))
    const stale = checkpointObject(checkpointValue("card", { ...cards.off, title: "before" }))
    for (const [id, obj] of [
      ["both", pinned],
      ["off", stale],
    ] as const) {
      db.query("insert into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,1)").run(
        obj.hash,
        obj.body,
        obj.size,
      )
      db.query(
        "insert or replace into checkpoint(kind,entity_id,hash,origin_edited,updated_at) values('card',?,?,0,1)",
      ).run(id, obj.hash)
    }
    for (const [id, dreaming] of [
      [1, 0],
      [2, 1],
      [3, null],
    ] as const)
      db.query("insert into story(id,card,head,next,updated,dreaming) values(?,'off',0,1,1,?)").run(id, dreaming)
    db.close()

    const data = open(file)
    try {
      assert.deepEqual(
        [1, 2, 3].map((id) => data.stories.get(StoryId.make(id))?.policy),
        [{ dream: false }, { dream: true }, null],
      )
      assert.deepEqual(
        data.stories.list().map((s) => [s.id, s.policy]),
        [
          [3, null],
          [2, { dream: true }],
          [1, { dream: false }],
        ],
      )
    } finally {
      data.close()
    }
    const raw = new Database(file)
    try {
      assert.equal(raw.query("pragma user_version").values()[0][0], version)
      assert.deepEqual(
        raw.query("select name from pragma_table_info('story') where name in ('dreaming','policy')").values(),
        [["policy"]],
      )
      for (const [id, card] of Object.entries(after))
        assert.deepEqual(
          JSON.parse((raw.query("select json from card where id = ?").get(id) as { json: string }).json),
          card,
          id,
        )
      const anchor = (id: string) =>
        raw.query("select b.body from checkpoint c join blob b on b.hash = c.hash where c.entity_id = ?").get(id) as {
          body: string
        }
      assert.deepEqual(JSON.parse(anchor("both").body), checkpointValue("card", after.both))
      assert.deepEqual(JSON.parse(anchor("off").body), checkpointValue("card", { ...after.off, title: "before" }))
      // the old bodies are collected
      for (const old of [pinned, stale])
        assert.equal(raw.query("select count(*) from blob where hash = ?").values(old.hash)[0][0], 0)
    } finally {
      raw.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
