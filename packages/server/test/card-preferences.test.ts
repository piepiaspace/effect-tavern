import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { checkpointObject } from "../src/checkpoint.ts"
import { library } from "../src/library.ts"
import { open } from "../src/data.ts"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asV43 } from "./v34.ts"

test("v43 takes the player-character flag and the per-card pack out of everything a library keeps", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v43-"))
  const path = join(dir, "tavern.db")
  try {
    const id = CardId.make("book")
    const first = open(path)
    const before = library({ data: first })
    before.cards.install(
      decodeCard({ id, title: "书", fiction: [{ id: "a", text: "城" }], greetings: [], lore: [], guard: [] }),
      { via: "file" },
    )
    first.close()

    // as v42 left it: the flag in the row, its anchor and a draft of it; a pack picked for each card
    const db = new Database(path)
    asV43(db)
    const row = JSON.parse(db.query<{ json: string }, [string]>("select json from card where id = ?").get(id)!.json)
    const anchor = db
      .query<{ hash: string; body: string }, [string]>(
        "select b.hash, b.body from checkpoint c join blob b on b.hash = c.hash where c.kind = 'card' and c.entity_id = ?",
      )
      .get(id)!
    const old = checkpointObject({ ...JSON.parse(anchor.body), hasPlayerCharacter: false })
    db.query(
      "insert or ignore into blob (hash, encoding, body, byte_len, created_at) select ?, encoding, ?, ?, created_at from blob where hash = ?",
    ).run(old.hash, old.body, old.size, anchor.hash)
    db.query("update checkpoint set hash = ? where hash = ?").run(old.hash, anchor.hash)
    db.query("update card set json = ?1, bytes = length(cast(?1 as blob)) where id = ?2").run(
      JSON.stringify({ ...row, hasPlayerCharacter: false }),
      id,
    )
    db.query(
      `insert into card_draft (id, hash, card, base_card, base_revision, summary, surface, created_at)
        values ('d', ?1, 'book', 'book', ?2, 's', 'chat', 1)`,
    ).run(old.hash, checkpointObject({ ...row, hasPlayerCharacter: false, id }).hash)
    db.query(
      `insert into mutation_receipt (id, op, summary, target_kind, target_id, before_hash, after_hash, surface, created_at)
        values ('r', 'cards.edit', 's', 'card', 'book', ?1, ?1, 'chat', 1)`,
    ).run(old.hash)
    db.exec(`insert or replace into local (card, json) values ('book', '{"id":"local","name":"book","card":"book","pack":null,"tags":["x"]}');
      pragma user_version = 42`)
    db.close()

    const data = open(path)
    const lib = library({ data })
    assert.equal(lib.checkpoints.get("card", id).standing.status, "clean")
    assert.deepEqual(data.locals.get(id)?.tags, ["x"])
    assert.equal("pack" in data.locals.get(id)!, false)
    data.close()

    const raw = new Database(path, { readonly: true })
    assert.deepEqual(raw.query("select 1 from blob where body like '%hasPlayerCharacter%'").values(), [])
    assert.deepEqual(raw.query("select 1 from card where bytes != length(cast(json as blob))").values(), [])
    assert.deepEqual(raw.query("pragma foreign_key_check").values(), [])
    const kept = checkpointObject(JSON.parse(anchor.body)).hash
    assert.deepEqual(
      raw
        .query(
          "select base_hash, head_hash from card_draft union all select before_hash, after_hash from mutation_receipt",
        )
        .values(),
      [
        [kept, kept],
        [kept, kept],
      ],
    )
    raw.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
