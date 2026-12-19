import { test } from "vite-plus/test"
import {
  CardId,
  HatId,
  ModelId,
  NodeId,
  PackId,
  PersonaId,
  ProviderId,
  SecretId,
  StoryId,
} from "@effect-tavern/runtime/src/ids.ts"
// The library (src/data.ts) in memory: a story's store is log.ts's Store, written change by change and read back as
// the same log, with head and next kept so a dropped id never returns; deleting a story takes its nodes with it; the
// local rows round-trip their JSON; the old player row migrates once.
import * as L from "@effect-tavern/runtime/src/log.ts"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { DatabaseSync } from "node:sqlite"
import { createStarterPack } from "@effect-tavern/runtime/src/starter-pack.ts"
import { canonicalJson, hashUtf8, type CheckpointKind } from "@effect-tavern/runtime/src/storage.ts"
import { library } from "../src/library.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"
import type { Filed } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { traced } from "../src/sqlite-calls.ts"

const v9Schema = readFileSync(new URL("fixtures/v9.sql", import.meta.url), "utf8")
const migratedEntry = (id: string, text: string) => ({
  id,
  text,
  activation: "always",
  access: { model: true, player: false },
  residency: "window",
})
type Row = Record<string, unknown>

function call(phase: Call["phase"], out: unknown = null): Call {
  return { kind: "call", phase, out, msgs: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ms: 0 }
}
/** Calls filed under a node through the story's store with no node change: a node-less change, head where it is. */
const fileUnder = <T extends L.Noded>(h: ReturnType<typeof L.hold<T, Filed>>, node: number, calls: Call[]) =>
  h.commit([h.log, { head: h.log.head }], { node: NodeId.make(node), calls })

// Previous releases allowed whitespace in player-owned IDs. Opening their library must preserve all references.
test("Previous releases allowed whitespace in player-owned IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-stored-ids-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    const card = library({ data: seed }).cards.create("Card").id
    const story = seed.stories.create(card)
    seed.close()
    const sql = new Database(file)
    sql.query("insert into persona(id,name,json) values (?,?,?)").run(" persona ", "P", JSON.stringify("text"))
    sql.exec("insert into hat(id,name,json) values (' hat ','H','{}')")
    sql.exec("insert into pack(id,name,json) values (' pack ','K','{}')")
    sql.query("update story set persona=' persona ', pack=' pack ' where id=?").run(story)
    sql.close()
    const data = open(file)
    try {
      assert.equal(data.personas.list()[0].id, " persona ")
      assert.ok(data.hats.list().some((hat) => hat.id === " hat "))
      assert.equal(data.packs.get(" pack ")?.id, " pack ")
      const saved = data.stories.get(story)
      assert.deepEqual([saved?.persona, saved?.pack], [" persona ", " pack "])
      assert.deepEqual(library({ data }).session(story).timeline().nodes, [])
    } finally {
      data.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A populated pre-checkpoint file with auto_vacuum=NONE. Its on-disk addresses agree with the editor's projections.
test("A populated pre-checkpoint file with auto_vacuum=NONE", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v9-checkpoints-"))
  const file = join(dir, "tavern.db")
  try {
    const old = new Database(file)
    old.exec(v9Schema)
    old.exec(`insert into pack values('plain','Plain','{}');
      insert into pack_default values(1,'plain');
      insert into persona_default values(1,'p');
      insert into hat values('tool','Tool','{"deliver":"tool"}');
      insert into persona values('p','Me','"我"');
      insert into local values('free','{"id":"local","name":"free","card":"free","tags":["mine"]}');
    `)
    const fragments = [
      { id: "voice", label: "  Voice  ", text: "old tail", at: "tail", enabled: false },
      { id: "skip", mode: "mute", text: "muted" },
      { id: "blank", text: "   " },
    ]
    const existing = { id: "voice", text: "existing entry" }
    const expected = [existing, { ...migratedEntry("voice-2", "old tail"), title: "Voice", at: "tail", enabled: false }]
    old
      .query("update pack set json=? where id='plain'")
      .run(JSON.stringify({ entries: [existing], fragments, names: { user: "Pack name", town: "港口" } }))
    old.query("update local set json=? where card='free'").run(
      JSON.stringify({
        id: "local",
        name: "free",
        card: "free",
        tags: ["mine"],
        names: { user: "Local name" },
        entries: [existing],
        fragments,
      }),
    )
    old.query("update persona set name=? where id='p'").run("{{old}}")
    const blank = { frame: [], fiction: [], greetings: [], rules: { fields: [] }, lore: [], guard: [] }
    const insertCard = old.query("insert into card(id,title,json,updated,origin) values(?,?,?,0,?)")
    const conditional = { id: "persona", text: "guest", when: { all: [] } }
    const dialogue = { id: "example", text: "hello", role: "assistant" }
    insertCard.run(
      "old",
      "Old",
      JSON.stringify({
        ...blank,
        title: "Old",
        summary: "山中旧事".repeat(32),
        names: { user: "罗伊", char: "牧师" },
        input: "note",
        frame: [
          { id: "persona", text: "courier" },
          { id: "pov", text: "wide angle" },
          { id: "setting", text: "salt road" },
          conditional,
          dialogue,
        ],
        lore: [{ id: "setting", layers: ["old shrine"], unlock: { all: [] }, offer: { any: [] } }],
      }),
      JSON.stringify({ via: "file", edited: true }),
    )
    insertCard.run("free", "Free", JSON.stringify(blank), JSON.stringify({ via: "builtin" }))
    insertCard.run(
      "blank",
      "Blank",
      JSON.stringify({
        ...blank,
        frame: [
          { id: "persona", mode: "mute", text: "Retired persona" },
          { id: "pov", mode: "mute", text: "Retired perspective" },
        ],
      }),
      null,
    )
    assert.equal(old.query("pragma auto_vacuum").values()[0][0], 0)
    old.exec(
      "insert into story(id,card,updated) values(17,'old',0); insert into node(story,id,json) values(17,0,'{\"id\":0,\"parent\":null}')",
    )
    const legacyCall = call("record", "旧追踪")
    old.query("insert into call(story,node,json) values(17,0,?)").run(JSON.stringify(legacyCall))
    old.exec(`update card set facets='{}' where id='old';
      create trigger fail_persona_upgrade before update of name on persona begin select raise(abort,'fail v13'); end`)
    old.close()
    assert.throws(() => open(file), /fail v13/)
    const v12 = new Database(file)
    assert.equal(v12.query("pragma user_version").values()[0][0], 12)
    const card12 = v12.query("select json, facets from card where id='old'").get() as { json: string; facets: string }
    assert.equal(JSON.parse(card12.json).persona, "courier")
    assert.equal(JSON.parse(card12.facets).lore, true)
    assert.ok(JSON.parse(card12.facets).tokens > 0)
    v12.exec("drop trigger fail_persona_upgrade")
    v12.close()
    const d = open(file)
    const mixed = d.calls(StoryId.make(17))
    const nextCall = call("narrate", "新追踪".repeat(100))
    fileUnder(L.hold(d.store(StoryId.make(17))), 0, [nextCall])
    assert.deepEqual(mixed.get(NodeId.make(0)), [legacyCall, nextCall])
    assert.deepEqual(mixed.list(), { 0: [legacyCall, nextCall] })
    const lib = library({ data: d })
    const { default: personaDefault, ...persona } = lib.personas.list()[0]
    const { default: packDefault, ...pack } = lib.packs.list().find((p) => p.id === "plain")!
    assert.ok(personaDefault && packDefault)
    assert.equal(persona.name, "")
    const inactive = lib.cards.get(CardId.make("blank"))
    assert.equal(inactive.persona, undefined)
    assert.deepEqual(inactive.fiction, [])
    const restoredCard = lib.cards.get(CardId.make("old"))
    assert.deepEqual(
      [restoredCard.hasPlayerCharacter, restoredCard.persona, restoredCard.fiction],
      [false, { name: "罗伊", text: "courier" }, [{ id: "pov", text: "wide angle" }, conditional, dialogue]],
    )
    assert.deepEqual(restoredCard.lore, [
      { id: "setting", text: "old shrine" },
      migratedEntry("setting-2", "salt road"),
    ])
    assert.deepEqual(pack.names, { town: "港口" })
    assert.deepEqual(restoredCard.names, { char: "牧师" })
    assert.deepEqual(pack.entries, expected)
    const targets: [CheckpointKind, string, unknown][] = [
      ["card", "old", restoredCard],
      ["hat", "tool", lib.hats.list()[0]],
      ["persona", "p", persona],
      ["pack", "plain", pack],
    ]
    for (const [kind, id, value] of targets) {
      const standing = lib.checkpoints.get(kind, id).standing
      assert.equal(standing.updatedAt, null)
      assert.equal(standing.status, "clean")
      assert.equal(standing.hash, hashUtf8(canonicalJson(value)))
    }
    // Make each working copy drift, then exercise the same revert path as the editor.
    lib.cards.save(CardId.make("old"), { ...restoredCard, lore: [] }, lib.cards.revision("old"))
    assert.equal(d.locals.get("free")?.pack, undefined)
    d.packs.put({ ...pack, entries: [] })
    for (const [kind, id] of [
      ["card", "old"],
      ["pack", "plain"],
    ] as const) {
      const { standing, rev } = lib.checkpoints.get(kind, id)
      assert.equal(standing.status, "drifted")
      const reverted = lib.checkpoints.mutate(kind, id, {
        action: "revert",
        expectedWorkingHash: standing.workingHash,
        expectedAnchorHash: standing.anchorHash,
        rev,
      })
      assert.equal(reverted.standing.status, "clean")
    }
    assert.deepEqual({ ...(d.cards.get("old") as object), id: "old" }, restoredCard)
    assert.deepEqual(d.packs.list().find((p) => p.id === "migrated-free")!.entries, expected)
    assert.deepEqual(d.packs.list().find((p) => p.id === "plain")!.entries, expected)
    assert.throws(() => lib.checkpoints.get("card", "free"))
    const story = d.stories.create(CardId.make("blank"))
    const body = canonicalJson(lib.cards.get(CardId.make("old")))
    const hash = hashUtf8(body)
    const tree = L.hold(d.store(story))
    tree.commit(L.add(tree.log, { parent: null }), { node: NodeId.make(0), calls: [call("narrate", body)] })
    const branchText = "被删的支线".repeat(30)
    const branch = tree.commit(L.add(tree.log, { parent: NodeId.make(0) }), {
      node: tree.log.next,
      calls: [call("narrate", [body, branchText])],
    }).node!
    tree.commit(L.drop(tree.log, branch.id))
    assert.deepEqual(d.calls(story).get(NodeId.make(0)), [call("narrate", body)])
    d.close()
    const db = new Database(file)
    db.exec("pragma foreign_keys=on")
    assert.equal(db.query("select 1 from blob where hash=?").get(hashUtf8(branchText)), null)
    assert.equal(db.query("pragma user_version").values()[0][0], 33)
    assert.equal(db.query("select count(*) from checkpoint where kind='local'").values()[0][0], 0)
    assert.equal(db.query("pragma auto_vacuum").values()[0][0], 2)
    assert.equal(
      db.query("select origin_edited from checkpoint where kind='card' and entity_id='old'").values()[0][0],
      1,
    )
    assert.throws(() => db.query("delete from blob where hash=?").run(hash), /foreign key/i)
    // A v11 library may already have a manual pin that differs from its working copy.
    const pinned = canonicalJson({
      ...pack,
      entries: [],
      fragments: [{ id: "pinned", text: "saved voice" }],
      switches: { pov: "custom", povText: " historical POV " },
    })
    const oldHash = hashUtf8(pinned)
    db.query("insert into blob values(?,'utf8',?,?,0)").run(oldHash, pinned, Buffer.byteLength(pinned))
    db.query("update checkpoint set hash=?, updated_at=123 where kind='pack' and entity_id='plain'").run(oldHash)
    const pinnedPersona = canonicalJson({ ...persona, name: "old\nname", text: "archived profile" })
    const pinnedHash = hashUtf8(pinnedPersona)
    db.query("insert into blob values(?,'utf8',?,?,0)").run(pinnedHash, pinnedPersona, Buffer.byteLength(pinnedPersona))
    db.query("update checkpoint set hash=?, updated_at=456 where kind='persona' and entity_id='p'").run(pinnedHash)
    db.query("update persona set name='Working name' where id='p'").run()
    db.exec(
      "drop index if exists story_pack; alter table story drop column pack; alter table story drop column policy; alter table story drop column budget; pragma user_version=11",
    )
    db.close()
    const edited = open(file)
    const checkpoints = library({ data: edited }).checkpoints
    const person = checkpoints.get("persona", "p").standing
    assert.equal(person.status, "drifted")
    assert.equal(person.updatedAt, 456)
    checkpoints.mutate("persona", "p", {
      action: "revert",
      expectedWorkingHash: person.workingHash,
      expectedAnchorHash: person.anchorHash,
    })
    assert.deepEqual(
      edited.personas.list().find((p) => p.id === "p"),
      { ...persona, name: "", text: "archived profile" },
    )
    const { standing: drift } = checkpoints.get("pack", "plain")
    assert.equal(drift.status, "drifted")
    assert.equal(drift.updatedAt, 123)
    assert.deepEqual(edited.packs.list().find((p) => p.id === "plain")!.entries, expected)
    checkpoints.mutate("pack", "plain", {
      action: "revert",
      expectedWorkingHash: drift.workingHash,
      expectedAnchorHash: drift.anchorHash,
    })
    assert.deepEqual(edited.packs.list().find((p) => p.id === "plain")!.entries, [
      migratedEntry("pinned", "saved voice"),
      { ...migratedEntry("custom-pov", "historical POV"), title: "自定义视角（迁移备份）", enabled: false },
    ])
    edited.cards.del("old")
    edited.close()
    const referenced = new Database(file)
    referenced.exec("pragma foreign_keys=on")
    assert.equal(referenced.query("select 1 from blob where hash=?").get(oldHash), null)
    assert.throws(() => referenced.query("delete from blob where hash=?").run(hash), /foreign key/i)
    referenced.close()
    const cleanup = open(file)
    cleanup.stories.delMany("blank", [story])

    cleanup.close()
    const final = new Database(file, { readonly: true })
    assert.equal(final.query("select 1 from blob where hash=?").get(hash), null)
    assert.deepEqual(final.query("select * from call_ref").all(), [])
    final.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("A v13 working row, its independently pinned pack, and a failed upgrade retried from disk", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v13-writing-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    seed.packs.put({ id: PackId.make("migrated-story"), name: "旧卡 · 迁移补充包" })
    seed.close()
    const db = new Database(file)
    const oldPack = {
      switches: { pov: "third", povText: "第三人称旧稿" },
      products: [{ id: "migrated-scene", text: "已有同名产物" }],
    }
    db.query("update pack set json=? where id='migrated-story'").run(JSON.stringify(oldPack))
    const scene = { id: "scene", role: "theater", shape: { kind: "text" }, text: "卡片原文" }
    const insertCard = db.query("insert into card(id,title,updated,json) values(?, ?, 0, ?)")
    insertCard.run("story", "旧卡", JSON.stringify({ products: [scene] }))
    insertCard.run("locked", "锁定产物", JSON.stringify({ products: [scene, { id: "inner", on: false }] }))
    insertCard.run("mounted-default", "挂载默认包", JSON.stringify({ products: [{ id: "inner", on: false }] }))
    const extra = { id: "extra", text: "旧尾部", at: "tail" }
    const lexicon = [{ pattern: "bad" }]
    const snippets = [{ name: "go", text: "GO" }]
    const format = [{ label: "标记", text: "*" }]
    const row = {
      id: "local",
      name: "story",
      card: "story",
      tags: ["shelf"],
      persona: null,
      names: { char: "她" },
      mounts: ["migrated-story", "gone"],
      entries: [extra],
      lexicon,
      snippets,
      format,
      switches: { pov: "custom", povText: " 本卡视角 ", echo: false, polish: false },
      products: [
        { id: "scene", text: "改写", trigger: "demand", on: true },
        { id: "new", label: "自建", text: "我的剧场", trigger: "demand", on: false },
      ],
    }
    const bare = { mounts: ["migrated-story"], products: [{ id: "notes", on: false }] }
    const locals = db.query("insert into local(card,json) values(?,?)")
    locals.run("story", JSON.stringify(row))
    locals.run("pure", JSON.stringify(bare))
    locals.run("empty", "{}")
    locals.run(
      "locked",
      JSON.stringify({
        products: [
          { id: "scene", label: "旧标签", on: false },
          { id: "inner", trigger: "demand" },
        ],
      }),
    )
    // Mounting the default above the card leaves this partial card declaration without a lower definition.
    const playerPatch = { id: "inner", label: "本卡命名", trigger: "demand" }
    locals.run("mounted-default", JSON.stringify({ mounts: ["starter"], products: [playerPatch] }))
    locals.run("orphan", JSON.stringify({ switches: { povText: "没有档位的旧稿" } }))
    const dead = canonicalJson({ entries: [{ id: "unused", text: "旧本卡锚点" }] })
    const hash = hashUtf8(dead)
    db.query("insert into blob values(?,'utf8',?,?,0)").run(hash, dead, Buffer.byteLength(dead))
    db.query("insert into checkpoint values('local','story',?,0,9)").run(hash)
    db.exec(
      "drop index if exists story_pack; alter table story drop column pack; alter table story drop column policy; alter table story drop column budget; pragma user_version=13; create trigger fail_rescue before insert on pack begin select raise(abort,'fail rescue'); end",
    )
    db.close()
    assert.throws(() => open(file), /fail rescue/)
    const failed = new Database(file)
    assert.equal(failed.query("pragma user_version").values()[0][0], 13)
    assert.deepEqual(JSON.parse(String(failed.query("select json from local where card='story'").values()[0][0])), row)
    assert.deepEqual(
      JSON.parse(String(failed.query("select json from pack where id='migrated-story'").values()[0][0])),
      oldPack,
    )
    failed.exec("drop trigger fail_rescue")
    failed.close()
    const upgraded = open(file)
    const packs = upgraded.packs.list()
    assert.deepEqual(
      packs.find((p) => p.id === "migrated-story")?.entries?.find((e) => e.id === "pov.third")?.text,
      "第三人称旧稿",
    )
    const rescue = packs.find((p) => p.id === "migrated-story-2")!
    assert.equal(rescue.name, "旧卡 · 迁移补充包 2")
    assert.deepEqual(rescue.entries, [
      extra,
      { ...migratedEntry("custom-pov", "本卡视角"), title: "自定义视角（迁移备份）", enabled: false },
    ])
    assert.deepEqual(rescue.theaters, [
      { id: "migrated-scene-2", text: "改写", trigger: "demand", on: false },
      row.products[1],
    ])
    assert.deepEqual(
      [rescue.lexicon, rescue.snippets, rescue.format],
      [
        [{ ...lexicon[0], id: "lexicon-1", tag: "cliche" }],
        [{ ...snippets[0], id: "snippets-1" }],
        [{ ...format[0], id: "format-1" }],
      ],
    )
    assert.equal(library({ data: upgraded }).checkpoints.get("pack", rescue.id).standing.status, "clean")
    assert.deepEqual(upgraded.locals.get("story"), {
      id: "local",
      name: "story",
      card: "story",
      tags: ["shelf"],
      persona: null,
      names: { char: "她" },
      pack: rescue.id,
    })
    assert.deepEqual(upgraded.locals.get("pure"), { id: "local", name: "pure", card: "pure", pack: "migrated-story" })
    assert.equal(upgraded.locals.get("empty"), undefined)
    assert.equal(packs.find((p) => p.id === "migrated-orphan")?.entries?.[0]?.text, "没有档位的旧稿")
    assert.equal(upgraded.locals.get("locked"), undefined)
    assert.equal(
      packs.some((p) => p.id === "migrated-locked"),
      false,
    )
    assert.deepEqual(packs.find((p) => p.id === "migrated-mounted-default")?.theaters, [
      { ...createStarterPack().theaters?.find((p) => p.id === "inner"), ...playerPatch },
    ])
    assert.equal(packs.length, 5)
    upgraded.close()
    const again = open(file)
    assert.deepEqual(again.packs.list(), packs)
    const lib = library({ data: again })
    const source = "migrated-story"
    again.locals.put({ id: "local", name: "picked", card: CardId.make("picked"), pack: PackId.make(source) })
    const story = again.stories.create(CardId.make("picked"), null, false, PackId.make(source))
    const guard = new Database(file)
    guard.exec(
      "create trigger fail_prune before delete on local when old.card='picked' begin select raise(abort,'fail prune'); end",
    )
    assert.throws(() => lib.packs.del(source), /fail prune/)
    assert.equal(again.locals.get("picked")?.pack, source)
    assert.equal(again.stories.get(story)?.pack, source)
    assert.ok(again.packs.get(source))
    guard.exec("drop trigger fail_prune")
    guard.close()
    lib.packs.del(source)
    assert.equal(again.locals.get("picked"), undefined)
    assert.equal(again.stories.get(story)?.pack, null)
    again.close()
    const raw = new Database(file, { readonly: true })
    assert.equal(raw.query("select 1 from checkpoint where kind='local'").get(), null)
    assert.equal(raw.query("select 1 from blob where hash=?").get(hash), null)
    raw.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A v14 file with real pins upgrades both copies. A restored card owns its full product even when its pack is gone.
test("A v14 file with real pins upgrades both copies", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v14-pack-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    const lib = library({ data: seed })
    const card = lib.cards.get(lib.cards.create("旧卡").id)
    lib.packs.put({ id: "montage", name: "剪辑" })
    const story = lib.stories.create(card.id)
    const orphan = seed.stories.create(CardId.make("lost"))
    const follow = seed.stories.create(CardId.make("follow"))
    seed.close()
    const db = new Database(file)
    const row = {
      switches: { pov: "second" },
      entries: [{ id: "pov.first", tag: "perspective", text: "我的视角", enabled: false }],
      switchSentences: {
        "pov.first": "一。",
        "pov.second": "第二人称。",
        "pov.third": "三。",
        "pov.none": "全景。",
        "echo.true": "转述。",
      },
      snippets: [{ name: "继续", text: "继续。" }],
    }
    db.query("update pack set json=? where id='montage'").run(JSON.stringify(row))
    db.query("insert into local(card,json) values(?,?)").run(
      card.id,
      JSON.stringify({ mounts: ["starter", "montage", "gone"] }),
    )
    db.query("insert into local(card,json) values('lost',?)").run(JSON.stringify({ mounts: ["gone"] }))
    const fiction = [
      { id: "scene", text: "A" },
      { id: "scene", text: "B" },
      { id: "fiction-2", text: "C" },
    ]
    db.query("update card set json=? where id=?").run(
      JSON.stringify({ ...card, fiction, pov: "none", povText: "当前视角" }),
      card.id,
    )
    const pin = (kind: string, id: string, value: unknown) => {
      const body = canonicalJson(value),
        hash = hashUtf8(body)
      db.query("insert or ignore into blob values(?,'utf8',?,?,0)").run(hash, body, Buffer.byteLength(body))
      db.query("update checkpoint set hash=?, updated_at=321 where kind=? and entity_id=?").run(hash, kind, id)
    }
    pin("pack", "montage", { id: "montage", name: "剪辑", ...row })
    pin("card", card.id, {
      ...card,
      fiction,
      pov: "none",
      povText: "  原视角  ",
      products: [
        { id: "notes", text: "旧记事" },
        { id: "inner", on: true },
        { id: "broken", text: "  列出所有选项，并显示状态栏。  ", role: "theater", shape: { kind: "bad" } },
      ],
    })
    db.exec(
      "drop index if exists story_pack; alter table story drop column pack; alter table story drop column policy; alter table story drop column budget; pragma user_version=14",
    )
    db.close()
    const data = open(file)
    const libraryAfter = library({ data })
    assert.deepEqual(
      [story, orphan, follow].map((s) => data.stories.get(s)?.pack),
      ["montage", null, "starter"],
    )
    assert.equal(data.locals.get("lost")?.pack, null)
    assert.equal(libraryAfter.checkpoints.get("pack", "montage").standing.status, "clean")
    const lines = data.packs.get("montage")!.entries!
    assert.deepEqual(
      lines.map((e) => [e.id, e.text, e.enabled !== false, e.tag]),
      [
        ["pov.first", "我的视角", false, "perspective"],
        ["pov.first-2", "一。", false, "perspective"],
        ["pov.second", "第二人称。", true, "perspective"],
        ["pov.third", "三。", false, "perspective"],
        ["pov.none", "全景。", false, undefined],
        ["echo.true", "转述。", false, "echo"],
      ],
    )
    const { standing, rev } = libraryAfter.checkpoints.get("card", card.id)
    assert.equal(standing.status, "drifted")
    assert.equal(standing.updatedAt, 321)
    libraryAfter.checkpoints.mutate("card", card.id, {
      action: "revert",
      expectedWorkingHash: standing.workingHash,
      expectedAnchorHash: standing.anchorHash,
      rev,
    })
    const restored = libraryAfter.cards.get(card.id)
    assert.equal(restored.hasPlayerCharacter, false)
    assert.deepEqual(
      restored.fiction.map((f) => f.id),
      ["scene", "fiction-2-2", "fiction-2"],
    )
    assert.deepEqual(
      restored.lore.map((e) => [e.text, e.enabled !== false]),
      [["  原视角  ", true]],
    )
    assert.deepEqual(restored.theaters, [{ id: "broken", text: "  列出所有选项，并显示状态栏。  " }])
    data.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The v15 preview already installed ordinary untagged entries. Match stock declarations only inside its starter pack.
test("The v15 preview already installed ordinary untagged entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v15-starter-"))
  const file = join(dir, "tavern.db")
  try {
    const data = open(file)
    const starter = createStarterPack()
    const entries = starter.entries!.map(({ tag: _tag, ...e }) => e)
    const untagged = { ...starter, entries }
    data.packs.put(untagged)
    const checkpoints = library({ data }).checkpoints
    const pin = checkpoints.get("pack", "starter")
    assert.equal(pin.standing.status, "drifted")
    const pinned = checkpoints.mutate("pack", "starter", {
      action: "pin",
      expectedWorkingHash: pin.standing.workingHash,
      expectedAnchorHash: pin.standing.anchorHash,
    })
    data.packs.put({
      ...untagged,
      entries: entries.map((e) => {
        if (e.id === "pov.third") return { ...e, text: "保留我的提示" }
        if (e.id === "language" || e.id === "verbosity.medium") return { ...e, tag: "perspective" }
        if (e.id === "echo.false") return { ...e, enabled: true }
        return e
      }),
    })
    const fork = { ...untagged, id: PackId.make("other") }
    data.packs.put(fork)
    data.close()
    const db = new Database(file)
    db.exec("alter table story drop column policy; alter table story drop column budget; pragma user_version=15")
    db.close()

    const upgraded = open(file)
    assert.deepEqual(upgraded.packs.get("other"), fork)
    const changed = upgraded.packs.get("starter")!.entries!
    assert.equal(changed.find((e) => e.id === "pov.third")?.tag, undefined)
    assert.equal(changed.find((e) => e.id === "pov.none")?.tag, undefined)
    assert.equal(changed.filter((e) => e.tag === "perspective").length, 4)
    assert.equal(changed.find((e) => e.id === "verbosity.medium")?.tag, "perspective")
    assert.equal(changed.find((e) => e.id === "echo.false")?.tag, "echo")
    assert.equal(changed.find((e) => e.id === "echo.false")?.enabled, false)
    assert.equal(changed.find((e) => e.id === "pov.second")?.enabled, false)
    const restored = library({ data: upgraded }).checkpoints
    const { standing } = restored.get("pack", "starter")
    assert.equal(standing.status, "drifted")
    assert.equal(standing.updatedAt, pinned.standing.updatedAt)
    restored.mutate("pack", "starter", {
      action: "revert",
      expectedWorkingHash: standing.workingHash,
      expectedAnchorHash: standing.anchorHash,
    })
    assert.deepEqual(upgraded.packs.get("starter")?.entries, starter.entries)
    upgraded.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

interface N extends L.Noded {
  text: string
  input?: { text: string; note?: string; invoke?: readonly string[] } // a turn's player input, what `turns` counts
  reply?: { type: string; text: string }[] // the model's parts; the text ones are the prose the search reads
}

test("Store: the authority commits, a fresh holder over the same rows equals it, and the next id is the stored one", async () => {
  const data = open(":memory:")
  // Store: the authority commits, a fresh holder over the same rows equals it, and the next id is the stored one.
  const story = data.stories.create(CardId.make("wuxia"))
  assert.deepEqual(
    { ...data.stories.get(story) },
    {
      id: story,
      card: "wuxia",
      persona: null,
      pack: null,
      yields: false,
      policy: null,
      budget: null,
      title: null,
      cardTitle: "wuxia",
    },
  )
  assert.equal(data.stories.get(StoryId.make(999)), undefined)
  const store = data.store<N>(story)
  const h = L.hold(store)
  h.commit(L.add(h.log, { parent: null, text: "r" }))
  h.commit(L.add(h.log, { parent: NodeId.make(0), text: "c" }))
  h.commit(L.amend(h.log, NodeId.make(1), { text: "c'" }))
  h.commit(L.drop(h.log, NodeId.make(1)))
  const back = L.hold(data.store<N>(story))
  assert.deepEqual(L.snapshot(back.log), { nodes: [{ id: 0, parent: null, text: "r" }], head: 0, next: 2 })
  assert.equal(back.commit(L.add(back.log, { parent: NodeId.make(0), text: "d" })).node!.id, 2)
  assert.throws(() => data.store<N>(StoryId.make(99)).read(), /no story 99/)
  // unrecognized reply part types on stored nodes are dropped on read
  back.commit(
    L.amend(back.log, NodeId.make(0), {
      reply: [
        { type: "text", text: "p" },
        { type: "unknown", text: "a" },
      ],
    }),
  )
  assert.deepEqual(data.store<N>(story).read()!.nodes[0].reply, [{ type: "text", text: "p" }])
  back.commit(L.amend(back.log, NodeId.make(0), { reply: undefined }))
  // Calls: filed under a node in order, read back by node; gone with the node, and with the story.
  const trace = data.calls(story)
  fileUnder(back, 0, [call("narrate"), call("record")])
  fileUnder(back, 2, [call("lookup")])
  // an amend updates the node in place (never cascades to its calls), and appends the calls it carries
  back.commit(L.amend(back.log, NodeId.make(0), { text: "r'" }), { node: NodeId.make(0), calls: [call("record")] })
  assert.deepEqual(trace.list(), {
    0: [call("narrate"), call("record"), call("record")],
    2: [call("lookup")],
  })
  back.commit(L.drop(back.log, NodeId.make(2)))
  assert.deepEqual(Object.keys(trace.list()), ["0"])
  // Only a story's last `traced` nodes keep their calls, last by newest call: the oldest go on each add, and an amended
  // old node is recent again (its earlier calls already gone), taking the slot of the then-oldest.
  {
    const long = data.stories.create(CardId.make("trim"))
    const t = L.hold(data.store<N>(long))
    const calls = data.calls(long)
    const count = traced + 5
    for (let i = 0; i < count; i++)
      t.commit(L.add(t.log, { parent: i ? NodeId.make(i - 1) : null, text: String(i) }), {
        node: t.log.next,
        calls: [call("narrate", i), call("record", i)],
      })
    const ids = (from: number) => Array.from({ length: count - from }, (_, k) => String(from + k))
    assert.deepEqual(Object.keys(calls.list()), ids(5))
    assert.deepEqual(calls.list()[NodeId.make(5)], [call("narrate", 5), call("record", 5)])
    fileUnder(t, 0, [call("narrate", "again")])
    assert.deepEqual(Object.keys(calls.list()), ["0", ...ids(6)])
    assert.deepEqual(calls.list()[NodeId.make(0)], [call("narrate", "again")])
    fileUnder(back, 0, [call("narrate", "other story")]) // another story's trim leaves this one alone
    assert.equal(Object.keys(calls.list()).length, traced)
    data.stories.del(long)
  }
  // Stories list newest first per card, each with its turns: on the head's line, the nodes with a player line or a note
  // to the narrator; a root without input (a greeting) and a node whose input is blank are none, and a swipe (a sibling
  // with the parent's input) is the one turn it versions. Deleting one cascades to its nodes.
  back.commit(L.add(back.log, { parent: NodeId.make(0), text: "said", input: { text: "hello" } }))
  back.commit(L.add(back.log, { parent: NodeId.make(3), text: "noted", input: { text: "", note: "slower" } }))
  back.commit(L.add(back.log, { parent: NodeId.make(4), text: "blank", input: { text: "" } }))
  assert.equal(data.stories.list("wuxia")[0].turns, 2) // the root "r" has no input, "blank" an empty one
  back.commit(L.add(back.log, { parent: NodeId.make(0), text: "said again", input: { text: "hello" } })) // a swipe of node 3: head 6
  assert.equal(data.stories.list("wuxia")[0].turns, 1) // the line is 6 → 0: one turn, the other line's not counted
  back.commit(L.checkout(back.log, NodeId.make(3))) // back on the first line, at its newest leaf
  assert.equal(data.stories.list("wuxia")[0].turns, 2)
  const second = data.stories.create(CardId.make("wuxia")) // made after the commits above: newest, so first
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.id, s.turns]),
    [
      [second, 0],
      [story, 2],
    ],
  )
  assert.equal(data.stories.list("other").length, 0)
  // The row's `last` is the input of the line's last turn (the note-only one here), null on the fresh story; a star is
  // a flag on the row, off by default and leaving `updated` alone.
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.starred, s.last]),
    [
      [false, null],
      [false, { text: "", note: "slower" }],
    ],
  )
  data.stories.star(story, true)
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => [s.id, s.starred]),
    [
      [second, false],
      [story, true],
    ],
  )
  // Let the next commit have a later millisecond than the second story’s creation.
  const created = Date.now()
  while (Date.now() <= created) await Bun.sleep(1)
  // The search: the head's line only (node 6, the swipe off the line, never hits), the earliest hit node first with the
  // field that hit (the line, then the note, then the prose) cut to a window, numbered by the turns up to it (the
  // greeting is turn 0), and the count of hit nodes; ASCII case folds; blank hits nothing.
  back.commit(L.amend(back.log, NodeId.make(0), { reply: [{ type: "text", text: "An opening scene." }] }))
  back.commit(
    L.add(back.log, {
      parent: NodeId.make(5),
      text: "rain",
      input: { text: "look up" },
      reply: [
        { type: "reasoning", text: "hidden hello" },
        { type: "text", text: "A rainy night " },
        { type: "text", text: "on Bamboo Ridge." },
      ],
    }),
  )
  const hits = (q: string) => data.stories.search("wuxia", q)
  assert.deepEqual(hits("hello"), [{ id: story, turn: 1, kind: "input", text: "hello", count: 1 }])
  assert.deepEqual(hits("SLOWER"), [{ id: story, turn: 2, kind: "note", text: "slower", count: 1 }])
  assert.deepEqual(hits("Ärger"), []) // only ASCII folds, on both sides: Ä stays Ä (SQLite's lower()), so the query must match as typed
  back.commit(L.add(back.log, { parent: NodeId.make(7), text: "umlaut", input: { text: "Ärger im İstanbul" } }))
  assert.deepEqual(hits("Ärger"), [{ id: story, turn: 4, kind: "input", text: "Ärger im İstanbul", count: 1 }])
  assert.deepEqual(hits("ärger"), [])
  assert.equal(hits("stan")[0].text, "Ärger im İstanbul") // the fold keeps the length: the window is cut where it was found
  back.commit(L.drop(back.log, NodeId.make(8)))
  assert.deepEqual(hits("bamboo"), [
    { id: story, turn: 3, kind: "reply", text: "A rainy night on Bamboo Ridge.", count: 1 },
  ])
  assert.deepEqual(hits("opening"), [{ id: story, turn: 0, kind: "reply", text: "An opening scene.", count: 1 }])
  assert.deepEqual(hits("n"), [{ id: story, turn: 0, kind: "reply", text: "An opening scene.", count: 2 }]) // the root and node 7
  assert.deepEqual([hits("hidden"), hits(""), hits("  ")], [[], [], []]) // a reasoning part is not prose
  assert.deepEqual(data.stories.search("other", "hello"), [])
  {
    const long = `${"x".repeat(50)}needle${"y".repeat(200)}`
    back.commit(L.add(back.log, { parent: NodeId.make(7), text: "long", input: { text: long } }))
    assert.equal(hits("needle")[0].text, `…${"x".repeat(30)}needle${"y".repeat(90)}…`)
    back.commit(L.drop(back.log, NodeId.make(9)))
  }
  // A batch delete takes the card's own among the ids given in one go, answering them; another card's and a stranger's
  // are skipped. The listing narrows to one story by id, none for another card's. Without a card the listing and the
  // search are every card's, each row naming its card, and one story is found by id alone.
  {
    const [x, y, z] = [
      data.stories.create(CardId.make("wuxia")),
      data.stories.create(CardId.make("wuxia")),
      data.stories.create(CardId.make("other")),
    ]
    assert.deepEqual(
      data.stories.list("wuxia", y).map((s) => s.id),
      [y],
    )
    assert.deepEqual([data.stories.list("wuxia", z), data.stories.list("wuxia", StoryId.make(9999))], [[], []])
    assert.deepEqual(
      data.stories.list(undefined, z).map((s) => [s.id, s.card]),
      [[z, "other"]],
    )
    assert.deepEqual(
      data.stories.list().map((s) => s.card),
      ["other", "wuxia", "wuxia", "wuxia", "wuxia"],
    )
    assert.deepEqual(data.stories.search(undefined, "hello"), data.stories.search("wuxia", "hello")) // "other" has none
    // the one row, its line walked alone, equal to its row in the whole listing
    assert.deepEqual(
      data.stories.list("wuxia", story)[0],
      data.stories.list("wuxia").find((s) => s.id === story),
    )
    assert.deepEqual(data.stories.delMany("wuxia", [x, y, z, StoryId.make(9999)]), [x, y])
    assert.equal(data.stories.list("other").length, 1)
    data.stories.del(z)
    assert.deepEqual(
      data.stories.list("wuxia").map((s) => s.id),
      [story, second], // the commits above made `story` the newer
    )
  }
  // A chip-only input is a player turn in both shelf counts and search result numbering.
  {
    const id = data.stories.create(CardId.make("chips"))
    const h = L.hold(data.store<N>(id))
    const g = h.commit(L.add(h.log, { parent: null, text: "greeting", input: { text: "" } })).node!
    const n = h.commit(
      L.add(h.log, {
        parent: g.id,
        text: "chip",
        input: { text: "", invoke: ["pack:p/guide"] },
        reply: [{ type: "text", text: "CHIP ONLY RESPONSE" }],
      }),
    ).node!
    assert.equal(data.stories.list("chips", id)[0].turns, 1)
    assert.equal(data.stories.search("chips", "CHIP ONLY RESPONSE")[0].turn, 1)
    assert.deepEqual(data.stories.list("chips", id)[0].last, n.input)
    data.stories.del(id)
  }
  data.stories.del(story)
  assert.deepEqual(
    data.stories.list("wuxia").map((s) => s.id),
    [second],
  )
  assert.throws(() => data.store<N>(story).read(), /no story/)
  assert.deepEqual(trace.list(), {})
  // A library made before `story.starred` existed gets the column on open, its rows unstarred.
  {
    const dir = mkdtempSync(join(tmpdir(), "tavern-old-"))
    const file = join(dir, "tavern.db")
    const old = new DatabaseSync(file)
    old.exec(`create table story (id integer primary key autoincrement, card text not null, title text, head integer,
    next integer not null default 0, updated integer not null);
    insert into story (card, updated) values ('wuxia', 1), ('other', 2);
    create table player (id integer primary key check (id = 1), json text not null);
    insert into player (id, json) values (1, '{"persona":{"wuxia":"monk"}}');`)
    old.close()
    const opened = open(file)
    assert.deepEqual(
      opened.stories.list("wuxia").map((s) => [s.starred, s.turns, s.last]),
      [[false, 0, null]],
    )
    // `story.persona` arrives with the card's pick as it stood: a running story keeps its persona through the upgrade
    assert.deepEqual(
      opened.stories.list().map((s) => [s.card, s.persona]),
      [
        ["other", null],
        ["wuxia", "monk"],
      ],
    )
    opened.stories.star(StoryId.make(1), true)
    assert.equal(opened.stories.list("wuxia")[0].starred, true)
    opened.close()
    rmSync(dir, { recursive: true, force: true })
  }
  // A library whose story table predates `autoincrement` is rebuilt on open: the rows and their nodes kept under the
  // same ids, and a deleted story's id never handed to the next one made (the client tells the placeholder from the
  // story it was on by the id).
  {
    const dir = mkdtempSync(join(tmpdir(), "tavern-noinc-"))
    const file = join(dir, "tavern.db")
    const old = new DatabaseSync(file)
    old.exec(`create table story (id integer primary key, card text not null, title text, head integer,
    next integer not null default 0, updated integer not null);
    create table node (story integer not null references story (id) on delete cascade, id integer not null,
    parent integer, json text not null, primary key (story, id));
    insert into story (id, card, head, updated) values (1, 'wuxia', 0, 1), (3, 'wuxia', 0, 2);
    insert into node (story, id, parent, json) values (1, 0, null, '{}'), (3, 0, null, '{}');`)
    old.close()
    const opened = open(file)
    assert.deepEqual(
      opened.stories.list("wuxia").map((s) => s.id),
      [3, 1],
    )
    opened.stories.del(StoryId.make(3))
    assert.equal(opened.stories.create(CardId.make("wuxia")), 4) // not 3 again
    opened.close()
    const after = new DatabaseSync(file)
    // 3's node cascaded with its story (foreign keys back on after the rebuild), 1's kept through it
    assert.deepEqual(
      (after.prepare("select story, id from node order by story").all() as Row[]).map((r) => [r["story"], r["id"]]),
      [[1, 0]],
    )
    after.close()
    rmSync(dir, { recursive: true, force: true })
  }
  // Personas by name; the player row: JSON in, the same out (which persona is on which card is the player's).
  data.personas.put({ id: PersonaId.make("friend"), name: "旧友", text: "你是替故人送还遗物的旧友。" })
  data.personas.put({ id: PersonaId.make("monk"), name: "行脚僧", text: "你是路过的行脚僧。" })
  assert.deepEqual(
    data.personas.list().map((p) => [p.id, p.text]),
    [
      ["friend", "你是替故人送还遗物的旧友。"],
      ["monk", "你是路过的行脚僧。"],
    ],
  ) // byte order: 旧 (U+65E7) before 行 (U+884C)
  data.personas.del("monk")
  assert.deepEqual(
    data.personas.list().map((p) => p.id),
    ["friend"],
  )
  // Hats: the row's id and name, the rest in the json column, the same hat back.
  const hat = {
    id: HatId.make("h"),
    name: "续写",
    narrate: { head: [{ role: "user" as const, text: "U" }] },
    review: { head: [] },
  }
  data.hats.put(hat)
  assert.deepEqual(data.hats.list(), [hat])
  data.hats.del("h")
  assert.deepEqual(data.hats.list(), [])
  // Two rows under one name (written before names were kept unique) list in id order, however often one is rewritten:
  // `insert or replace` gives it a new rowid, and the settings list must not swap them under the player.
  data.hats.put({ id: HatId.make("y"), name: "同名" })
  data.hats.put({ id: HatId.make("z"), name: "同名" })
  data.hats.put({ id: HatId.make("y"), name: "同名", narrate: { head: [{ role: "user", text: "改" }] } })
  assert.deepEqual(
    data.hats.list().map((x) => x.id),
    ["y", "z"],
  )
  data.hats.del("y")
  data.hats.del("z")
  // Secrets and providers: the same named-row shape; routing: one row, JSON in, the same out.
  const secret = { id: SecretId.make("s"), name: "Key", type: "api_key" as const, value: "sk-0123456789abcdef" }
  data.secrets.put(secret)
  assert.deepEqual(data.secrets.list(), [secret])
  const provider = {
    id: ProviderId.make("p"),
    name: "Relay",
    enabled: true,
    defaultFormat: "anthropic" as const,
    endpoints: { anthropic: { url: "https://relay.example/v1", exactPrefix: true } },
    secret: SecretId.make("s"),
    proxy: false as const,
    models: [{ id: ModelId.make("m"), format: "openai-compatible" as const, capabilities: { prefill: true } }],
  }
  data.providers.put(provider)
  assert.deepEqual(data.providers.list(), [provider])
  data.providers.del(ProviderId.make("p"))
  data.secrets.del(SecretId.make("s"))
  assert.deepEqual([data.providers.list(), data.secrets.list()], [[], []])
  assert.equal(data.routing.read(), undefined)
  data.routing.write(routing)
  assert.deepEqual(data.routing.read(), routing)
  assert.equal(data.locals.get("wuxia"), undefined)
  const here = {
    id: "local",
    name: "wuxia",
    card: CardId.make("wuxia"),
    persona: PersonaId.make("friend"),
    mounts: ["k"],
  }
  data.locals.put(here)
  assert.deepEqual(data.locals.get("wuxia"), here)
  assert.deepEqual(data.locals.list(), [here])
  data.close()
  // The player row of a library from before layer.ts: once, on open, into the overlay and a local
  // row per card, a pack's `theaters` into its product patches; then the table is gone and a second open changes nothing.
  // The overlay then folds over the first-party pack (#239), the install's default; its asks go.
  {
    const dir = mkdtempSync(join(tmpdir(), "tavern-player-"))
    const file = join(dir, "tavern.db")
    const old = new DatabaseSync(file)
    const player = {
      writing: { pov: "first", echo: false, agency: "free", polish: false, lexicon: [{ pattern: "x", hint: "h" }] },
      global: [
        { id: "language", text: "L" }, // no mode: a global fragment yielded
        { id: "style", text: "S", mode: "override", when: { all: [] }, role: "user" },
      ],
      forCard: { wuxia: [{ id: "voice", text: "V" }], other: [] },
      persona: { wuxia: "monk" },
      packs: { wuxia: ["kit", "gone"] },
      names: { wuxia: { char: "C" } },
      tags: { yandao: ["t"] },
      asks: [{ id: "lookup", text: "ASK" }, { id: "slotless" }],
      products: { options: true, inner: false },
      theaters: [{ id: "town", label: "T", text: "gossip", on: true }],
      snippets: [{ name: "q", text: "Q" }],
      format: [{ label: "k", text: "K" }],
    }
    old.exec(`create table player (id integer primary key check (id = 1), json text not null);
    create table pack (id text primary key, name text not null, json text not null);`)
    old.prepare("insert into player (id, json) values (1, ?)").run(JSON.stringify(player))
    old
      .prepare("insert into pack (id, name, json) values (?, ?, ?)")
      .run(
        "kit",
        "Kit",
        JSON.stringify({ theaters: [{ id: "town", text: "pack" }], snippets: [{ name: "p", text: "P" }] }),
      )
    old
      .prepare("insert into pack (id, name, json) values (?, ?, ?)")
      .run("older", "Older", JSON.stringify({ products: { options: false } })) // before §七: a map that did nothing
    old.close()
    const s = createStarterPack()
    const check = (d: ReturnType<typeof open>) => {
      assert.deepEqual(
        d.packs
          .list()
          .map((p) => p.id)
          .sort(),
        ["kit", "migrated-wuxia", "older", "starter"],
      )
      const [overlay, kit, older] = ["starter", "kit", "older"].map((id) => d.packs.list().find((p) => p.id === id)!)
      assert.equal(d.packs.default(), "starter")
      const [options, inner] = s.theaters!
      assert.deepEqual(overlay, {
        ...s,
        entries: [
          ...s.entries!.filter((e) => e.tag === undefined && e.id !== "language"),
          migratedEntry("language", "L"),
          migratedEntry("style", "S"),
          ...switchEntries(s, ["pov.first", "echo.false", "agency.free"]),
        ],
        theaters: [
          { ...options, on: true },
          { ...inner, on: false },
          { id: "town", label: "T", text: "gossip", on: true },
        ],
        lexicon: [...s.lexicon!, { id: `lexicon-${s.lexicon!.length + 1}`, pattern: "x", tag: "cliche" }],
        snippets: [...s.snippets!, { id: "snippets-6", name: "q", text: "Q" }],
        format: [...s.format!, { id: "format-6", label: "k", text: "K" }],
      })
      assert.deepEqual(kit, {
        id: "kit",
        name: "Kit",
        theaters: [{ id: "town", text: "pack" }],
        snippets: [{ id: "snippets-1", name: "p", text: "P" }],
      })
      assert.deepEqual(older, { id: "older", name: "Older" })
      assert.deepEqual(d.locals.get("wuxia"), {
        id: "local",
        name: "wuxia",
        card: "wuxia",
        names: { char: "C" },
        pack: "migrated-wuxia",
        persona: "monk",
      })
      assert.deepEqual(d.packs.list().find((p) => p.id === "migrated-wuxia")?.entries, [migratedEntry("voice", "V")])
      assert.deepEqual(d.locals.get("yandao"), {
        id: "local",
        name: "yandao",
        card: "yandao",
        tags: ["t"],
      })
      assert.equal(d.locals.get("other"), undefined)
    }
    const first = open(file)
    check(first)
    first.packs.put({ id: PackId.make("kit"), name: "Kit" }) // an edit after the migration must survive the next open
    first.close()
    const second = open(file)
    assert.deepEqual(
      second.packs.list().find((p) => p.id === "kit"),
      { id: "kit", name: "Kit" },
    )
    second.close()
    rmSync(dir, { recursive: true, force: true })
  }
  // The `base` row of a library from before §十: once, on open, into the overlay, then gone. Lists the overlay's first, the
  // base's copy standing on a shared key (it was the higher rank), switches and product patches by key with the base's on
  // top; a base fragment with no mode overrode the card, and says so now. With no overlay stored, it becomes one. The
  // overlay then folds over the first-party pack the same way (#239), its asks gone.
  {
    const dir = mkdtempSync(join(tmpdir(), "tavern-base-"))
    const file = join(dir, "tavern.db")
    const put = (d: DatabaseSync, id: string, name: string, json: unknown) =>
      d.prepare("insert into pack (id, name, json) values (?, ?, ?)").run(id, name, JSON.stringify(json))
    const old = new DatabaseSync(file)
    old.exec("create table pack (id text primary key, name text not null, json text not null)")
    put(old, "harness", "内置", {
      fragments: [
        { id: "a", text: "OVER-A" },
        { id: "s", text: "OVER-S" },
      ],
      switches: { pov: "second", verbosity: "concise" },
      asks: [{ id: "lookup", text: "OVER" }],
      products: [{ id: "notes", label: "OVER", text: "OVER" }],
      lexicon: [{ pattern: "o" }, { pattern: "shared", hint: "OVER", max: 1 }],
      snippets: [{ name: "q", text: "OVER" }],
    })
    put(old, "base", "全局基底", {
      fragments: [
        { id: "s", text: "BASE-S" },
        { id: "b", text: "BASE-B", mode: "yield" },
      ],
      switches: { pov: "third" },
      asks: [
        { id: "lookup", text: "BASE" },
        { id: "direct", text: "BASE-D" },
      ],
      products: [
        { id: "notes", text: "BASE", on: false },
        { id: "town", text: "gossip" },
      ],
      lexicon: [{ pattern: "shared", hint: "BASE", max: 3, enabled: false }, { pattern: "b" }],
      entries: [{ id: "e", text: "E." }],
      format: [{ label: "k", text: "K" }],
      names: { place: "B" },
    })
    put(old, "kit", "Kit", {})
    old.close()
    const s = createStarterPack()
    const [options, inner] = s.theaters!
    const merged = {
      ...s,

      theaters: [options, inner, { id: "town", text: "gossip" }],
      entries: [
        ...s.entries!.filter((e) => e.tag === undefined),
        { id: "e", text: "E." },
        migratedEntry("a", "OVER-A"),
        migratedEntry("s", "BASE-S"),
        migratedEntry("b", "BASE-B"),
        ...switchEntries(s, ["pov.third", "echo.true", "agency.strict", "verbosity.concise"]),
      ],
      lexicon: [
        ...s.lexicon!,
        { id: `lexicon-${s.lexicon!.length + 1}`, pattern: "o", tag: "cliche" },
        { id: `lexicon-${s.lexicon!.length + 2}`, pattern: "shared", tag: "density", max: 3, enabled: false },
        { id: `lexicon-${s.lexicon!.length + 3}`, pattern: "b", tag: "cliche" },
      ],
      snippets: [...s.snippets!, { id: "snippets-6", name: "q", text: "OVER" }],
      format: [...s.format!, { id: "format-6", label: "k", text: "K" }],
      names: { place: "B" },
    }
    const ids = (d: ReturnType<typeof open>) =>
      d.packs
        .list()
        .map((p) => p.id)
        .sort()
    const first = open(file)
    assert.deepEqual(ids(first), ["kit", "starter"])
    assert.deepEqual(
      first.packs.list().find((p) => p.id === "starter"),
      merged,
    )
    first.close()
    const second = open(file)
    assert.deepEqual(
      second.packs.list().find((p) => p.id === "starter"),
      merged,
    ) // the second open changes nothing
    second.close()

    const lone = join(dir, "lone.db")
    const had = new DatabaseSync(lone)
    had.exec("create table pack (id text primary key, name text not null, json text not null)")
    put(had, "base", "全局基底", { names: { n: "N" } })
    had.close()
    const alone = open(lone)
    assert.deepEqual(alone.packs.list(), [{ ...s, names: { n: "N" } }])
    alone.close()

    const nil = join(dir, "nil.db")
    const none = new DatabaseSync(nil)
    none.exec("create table pack (id text primary key, name text not null, json text not null)")
    put(none, "base", "全局基底", {})
    none.close()
    const blank = open(nil)
    assert.deepEqual(blank.packs.list(), [s]) // nothing in it: no overlay, the first-party pack as it ships
    blank.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const routing = { default: { provider: "p", model: "m" }, stages: { lookup: { provider: "p", model: "n" } } }

function switchEntries(starter: ReturnType<typeof createStarterPack>, enabled: string[]) {
  return starter
    .entries!.filter((entry) => entry.tag !== undefined)
    .map((entry) => {
      const item = { ...entry }
      if (enabled.includes(item.id)) delete item.enabled
      else item.enabled = false
      return item
    })
}

// Nodes written before Step 2/3 (holding `reply` and `products` without `settlementStatus`/`changes`/`deliveries`/`opportunities`)
// are upgraded once on open: world records/tables move to `changes`, chronicle/theater stay in `products`.
test("Nodes written before Step 2/3 (holding `reply` and `products` without `settlementStatus`/`changes`/`deliveri", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-nodes-"))
  const file = join(dir, "tavern.db")
  const old = new DatabaseSync(file)
  old.exec(`create table story (id integer primary key autoincrement, card text not null, title text, head integer,
    next integer not null default 0, updated integer not null, starred integer not null default 0, persona text);
    create table node (story integer not null references story (id) on delete cascade, id integer not null,
    parent integer, json text not null, primary key (story, id));`)
  old.prepare("insert into story (id, card, head, next, updated) values (1, 'wuxia', 0, 1, 1)").run()
  old.prepare("insert into node (story, id, parent, json) values (1, 0, null, ?)").run(
    JSON.stringify({
      id: 0,
      parent: null,
      input: { text: "hi" },
      read: [],
      beats: [],
      answers: {},
      end: "end",
      brief: { must: [], may: [] },
      reply: [{ type: "text", text: "prose" }],
      fired: [],
      violated: [],
      products: {
        notes: "N",
        scene: { place: "亭", present: [] },
        people: [{ name: "李鹤", note: "故人" }],
      },
    }),
  )
  old.close()
  const opened = open(file)
  const snap = opened.store<Record<string, unknown> & L.Noded>(StoryId.make(1)).read()!
  const migrated = snap.nodes[0]
  assert.deepEqual(migrated["stages"], { record: { status: "committed" }, lookup: { status: "committed" } })
  assert.equal("settlementStatus" in migrated, false)
  assert.equal("products" in migrated, false)
  assert.equal("changes" in migrated, false)
  assert.equal("opportunities" in migrated, false)
  assert.deepEqual(migrated["deliveries"], [])
  for (const gone of ["patches", "events", "record", "end"]) assert.equal(gone in migrated, false, gone)
  assert.equal(migrated["proseStatus"], "generated")
  assert.deepEqual(migrated["theaters"], {})
  opened.close()
  rmSync(dir, { recursive: true, force: true })
})

test("A late failure rolls back the whole baseline: DDL, player/base conversion, nodes and version together", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-baseline-"))
  const file = join(dir, "tavern.db")
  const old = new DatabaseSync(file)
  old.exec(`
    create table story (id integer primary key, card text not null, title text, head integer,
      next integer not null default 0, updated integer not null);
    create table node (story integer not null references story(id) on delete cascade, id integer not null,
      parent integer, json text not null, primary key (story, id));
    create table player (id integer primary key, json text not null);
    create table pack (id text primary key, name text not null, json text not null);
    insert into story values (7, 'card', 'Kept', 1, 2, 123);
    insert into player values (1, '{"persona":{"card":"friend"},"products":{"options":true}}');
    insert into pack values ('base', 'Base', '{"fragments":[{"id":"style","text":"Keep me"}]}');
    insert into node values (7, 0, null, '{"reply":[],"products":{"notes":"first"}}');
    insert into node values (7, 1, 0, '{"reply":[],"products":{"scene":{"place":"inn"}}}');
    create trigger fail_upgrade before update on node when old.id = 1 begin select raise(abort, 'upgrade fault'); end;
  `)
  const beforeStory = old.prepare("select * from story").all()
  const beforeNodes = old.prepare("select * from node order by id").all()
  old.close()
  assert.throws(() => open(file), /upgrade fault/)
  const failed = new DatabaseSync(file)
  assert.equal((failed.prepare("pragma user_version").get() as Row)["user_version"], 0)
  assert.deepEqual(failed.prepare("select * from story").all(), beforeStory)
  assert.deepEqual(failed.prepare("select * from node order by id").all(), beforeNodes)
  assert.equal(failed.prepare("select count(*) as n from player").get()!.n, 1)
  assert.equal(failed.prepare("select count(*) as n from pack where id = 'base'").get()!.n, 1)
  assert.equal(failed.prepare("select count(*) as n from pack where id = 'harness'").get()!.n, 0)
  assert.equal(failed.prepare("select name from sqlite_master where name = 'names'").get(), undefined)
  failed.exec("drop trigger fail_upgrade")
  failed.close()
  const retried = open(file)
  assert.equal(retried.stories.get(StoryId.make(7))!.persona, "friend")
  assert.equal(retried.packs.list()[0].entries!.find((f) => f.id === "style")!.text, "Keep me")
  retried.close()
  const upgraded = new DatabaseSync(file)
  assert.equal(
    upgraded.prepare("select json_extract(json, '$.stages.record.status') as s from node where id = 0").get()!.s,
    "committed",
  )
  assert.equal(upgraded.prepare("pragma foreign_key_check").all().length, 0)
  upgraded.close()
  // The hot open reads only the stamp. No table probes, DDL or JSON migration scan recur.
  const queries: string[] = []
  // Preserve the methods to wrap them with their actual database receiver below.
  // eslint-disable-next-line typescript/unbound-method
  const prepare = Database.prototype.query
  // eslint-disable-next-line typescript/unbound-method
  const exec = Database.prototype.exec
  Database.prototype.query = new Proxy(prepare, {
    apply(target, db, [sql]: [string]) {
      queries.push(sql)
      return Reflect.apply(target, db, [sql])
    },
  })
  Database.prototype.exec = function (sql) {
    queries.push(sql)
    return exec.call(this, sql)
  }
  try {
    open(file).close()
  } finally {
    Database.prototype.query = prepare
    Database.prototype.exec = exec
  }
  assert.ok(queries.some((sql) => /pragma user_version/i.test(sql)))
  assert.ok(
    !queries.some((sql) => /json_extract|sqlite_master|pragma_table_info|create table|alter table/i.test(sql)),
    queries.join("\n"),
  )
  // A v6 library keeps installed cards through the remaining upgrades.
  const legacyFile = join(dir, "v6.db")
  const legacy = new DatabaseSync(legacyFile)
  legacy.exec(v9Schema)
  legacy.exec(`create table draft (id text primary key, json text not null);
    insert into draft (id, json) values ('x', '{}');
    insert into card (id, title, json, updated) values ('kept', '留下', '{}', 0);
    drop table pack_default; drop table network; pragma user_version = 6`)
  legacy.close()
  open(legacyFile).close()
  const stepped = new DatabaseSync(legacyFile)
  assert.equal(stepped.prepare("select title from card where id = 'kept'").get()!.title, "留下")
  stepped.exec("pragma user_version = 999")
  stepped.close()
  assert.throws(() => open(legacyFile), /newer than supported/)
  rmSync(dir, { recursive: true, force: true })
})

// The default pack (#239). A fresh library is seeded with the first-party pack once, at creation, marked the default;
// one whose player deleted every pack stays empty. A library from before: every pack and local row loses its asks, a
// `product.<id>` ask becoming that product's text (a text the row's own patch writes stands); with no harness row the
// first-party pack is seeded under a free id, with one the overlay folds over it (lists by key, a product patch over
// the whole product, switches by key) and the harness row goes.
test("The default pack (#239)", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-default-pack-"))
  const s = createStarterPack()
  const fresh = join(dir, "fresh.db")
  const made = open(fresh)
  assert.deepEqual([made.packs.list(), made.packs.default()], [[s], "starter"])
  made.packs.del("starter")
  assert.equal(made.packs.default(), null)
  made.close()
  const reopened = open(fresh)
  assert.deepEqual([reopened.packs.list(), reopened.packs.default()], [[], null])
  reopened.close()

  /** A library one step before: `pack_default` not there yet, the rows as given. */
  const before = (name: string, packs: Record<string, unknown>, locals: Record<string, unknown> = {}) => {
    const file = join(dir, name)
    const old = new DatabaseSync(file)
    old.exec(v9Schema)
    old.exec("drop table pack_default; pragma user_version=8")
    for (const [id, json] of Object.entries(packs))
      old
        .prepare("insert into pack (id, name, json) values (?, ?, ?)")
        .run(id, id === "harness" ? "内置" : id, JSON.stringify(json))
    for (const [card, json] of Object.entries(locals))
      old.prepare("insert into local (card, json) values (?, ?)").run(card, JSON.stringify(json))
    old.close()
    return open(file)
  }
  const asks = [
    { id: "product.notes", text: "ASKED-NOTES" },
    { id: "product.town", text: "ASKED-TOWN" },
    { id: "product.mine", text: "ASKED-MINE" },
    { id: "product.muted", text: "" },
    { id: "product.blank", text: "   " },
    { id: "lookup", text: "GONE" },
  ]
  const plain = before(
    "plain.db",
    {
      starter: { fragments: [{ id: "style", text: "MINE" }] },
      kit: {
        products: [
          { id: "town", text: "OWN" },
          { id: "mine", on: true },
        ],
        asks,
      },
    },
    { wuxia: { id: "local", name: "wuxia", card: "wuxia", asks } },
  )
  assert.deepEqual(
    plain.packs
      .list()
      .map((p) => p.id)
      .sort(),
    ["kit", "migrated-wuxia", "starter", "starter-2"],
  )
  assert.equal(plain.packs.default(), "starter-2") // the name was taken: the player's own pack kept
  assert.deepEqual(
    plain.packs.list().find((p) => p.id === "starter-2"),
    { ...s, id: "starter-2" },
  )
  assert.deepEqual(
    plain.packs.list().find((p) => p.id === "kit"),
    {
      id: "kit",
      name: "kit",
      theaters: [
        { id: "town", text: "OWN" },
        { id: "mine", on: true, text: "ASKED-MINE" },
      ],
    },
  )
  assert.deepEqual(plain.locals.get("wuxia"), {
    id: "local",
    name: "wuxia",
    card: "wuxia",
    pack: "migrated-wuxia",
  })
  assert.deepEqual(plain.packs.list().find((p) => p.id === "migrated-wuxia")?.theaters, [
    { id: "town", text: "ASKED-TOWN" },
    { id: "mine", text: "ASKED-MINE" },
  ])
  plain.close()

  const [options, inner] = s.theaters!
  const custom = before("custom.db", {
    harness: {
      fragments: [
        { id: "language", text: "L", mode: "override" },
        { id: "voice", text: "V" },
      ],
      switches: { pov: "third", verbosity: "concise" },
      products: [
        { id: "options", on: false },
        { id: "notes", on: true },
      ],
      asks: [
        { id: "product.notes", text: "MY-NOTES" },
        { id: "product.inner", text: "MY-INNER" },
        { id: "narrate.role", text: "R" },
      ],
      lexicon: [{ pattern: "不是*而是", hint: "MINE" }, { pattern: "新词" }],
      snippets: [{ name: "继续", text: "接着写。", note: true }],
      names: { user: "阿青" },
    },
  })
  assert.deepEqual([custom.packs.list().map((p) => p.id), custom.packs.default()], [["starter"], "starter"])
  assert.deepEqual(custom.packs.list()[0], {
    ...s,
    entries: [
      ...s.entries!.filter((e) => e.tag === undefined && e.id !== "language"),
      migratedEntry("language", "L"),
      migratedEntry("voice", "V"),
      ...switchEntries(s, ["pov.third", "echo.true", "agency.strict", "verbosity.concise"]),
    ],
    theaters: [
      { ...options, on: false },
      { ...inner, text: "MY-INNER" },
    ],
    lexicon: [
      ...s.lexicon!.map((e) =>
        e.pattern === "不是.{0,18}?而是" ? { id: "lexicon-12", pattern: e.pattern, tag: "cliche" } : e,
      ),
      { id: `lexicon-${s.lexicon!.length + 1}`, pattern: "新词", tag: "cliche" },
    ],
    snippets: s.snippets!.map((x) =>
      x.name === "继续" ? { id: "snippets-2", name: "继续", text: "接着写。", note: true } : x,
    ),
  })
  custom.close()
  rmSync(dir, { recursive: true, force: true })
})

// The lock: one process per library file. A lock naming a live process (here our parent) is not ours: opening fails or isolates into
// a fresh library only with explicit isolateOnBusy; a dead owner is taken over, and on exit the lock goes.
test("The lock: one process per library file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-lock-"))
  const file = join(dir, "tavern.db")
  writeFileSync(`${file}.lock`, String(process.ppid))
  assert.throws(
    () => open(file),
    (e: Error) => e.message.includes(file) && e.message.includes(String(process.ppid)),
  )
  // Without an application handler, SIGTERM cleans every library and retains signal termination.
  const childFiles = [join(dir, "one.db"), join(dir, "two.db")]
  const stopped = spawnSync(process.execPath, [
    "-e",
    `import { open } from ${JSON.stringify(new URL("../src/data.ts", import.meta.url).href)}
     for (const file of process.argv.slice(1)) open(file)
     process.kill(process.pid, "SIGTERM")
     await Bun.sleep(1000)`,
    ...childFiles,
  ])
  assert.equal(stopped.signal, "SIGTERM", stopped.stderr.toString())
  for (const childFile of childFiles) assert.ok(!existsSync(`${childFile}.lock`))
  const other = open(file, { isolateOnBusy: true })
  assert.equal(other.file, join(dir, String(process.pid), "tavern.db"))
  assert.equal(readFileSync(`${other.file}.lock`, "utf8"), String(process.pid))
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.ppid)) // the owner's lock untouched
  other.close()
  writeFileSync(`${file}.lock`, String(spawnSync("true").pid)) // exited: a stale lock
  const taken = open(file)
  assert.equal(taken.file, file)
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.pid))
  // Ctrl-C can be handled by interactive play while this library stays open.
  const interrupted = Promise.withResolvers<void>()
  process.once("SIGINT", () => interrupted.resolve())
  process.kill(process.pid, "SIGINT")
  await interrupted.promise
  assert.equal(readFileSync(`${file}.lock`, "utf8"), String(process.pid))
  assert.equal(open(file).file, file) // our own lock (Vite re-evaluating the module): the same library
  taken.close()
  process.on("exit", () => {
    assert.ok(!existsSync(`${file}.lock`))
    rmSync(dir, { recursive: true })
  })
})

test("v23 -> v24 migration converts cards, packs, anchors, facets, and nodes to the unified state tree", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-v23-v24-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    seed.close()
    const db = new Database(file)
    const legacyCard = {
      id: "legacy",
      title: "Legacy",
      fiction: [{ id: "f", text: "Scene." }],
      greetings: [{ text: "Hi", do: [{ path: "hp", set: 5 }] }],
      lore: [],
      guard: [],
      rules: {
        fields: [{ path: "hp", type: "int", min: 0, max: 100, initial: 10 }],
        over: { path: "hp", op: "lte", value: 0 },
      },
      products: [
        {
          id: "options",
          role: "theater",
          text: "Next.",
          shape: { kind: "list", max: 3 },
          when: { all: [] },
          surface: "composer",
          on: true,
        },
        {
          id: "cast",
          role: "theater",
          text: "Cast.",
          shape: {
            kind: "table",
            max: 5,
            columns: [
              { key: "name", type: "text" },
              { key: "role", type: "enum", catalog: "roles" },
            ],
          },
        },
        {
          id: "status",
          role: "theater",
          text: "Status.",
          shape: {
            kind: "record",
            keys: [
              { key: "n", type: "int" },
              { key: "ok", type: "boolean" },
              { key: "mood", type: "enum", options: ["a", "b"] },
            ],
          },
        },
        { id: "aside", role: "theater", text: "Aside.", shape: { kind: "text" } },
        { id: "short", role: "theater", text: "Short.", shape: { kind: "text", max: 120 } },
        { id: "scene", role: "world", text: "World.", shape: { kind: "record", keys: [] } },
        { id: "notes", role: "chronicle", text: "Notes.", shape: { kind: "text" } },
        { id: "inner", on: false },
      ],
      passages: [{ when: { all: [] }, text: "Next.", do: [{ path: "hp", set: 1 }], digest: ["notes"] }],
      media: {
        illustrations: [{ product: "scene" }],
        bgm: { product: "bgm" },
      },
    }
    const legacyPack = {
      id: "legacy-pack",
      name: "Legacy Pack",
      products: [
        { id: "gossip", role: "theater", text: "Gossip.", shape: { kind: "text" }, when: { all: [] } },
        { id: "notes", role: "chronicle", text: "Notes.", shape: { kind: "text" } },
        { id: "options", on: false },
      ],
    }
    const { id: _pid, name: _pname, ...legacyPackBody } = legacyPack
    db.query("insert into card(id,title,json,updated,facets,origin) values(?,?,?,0,null,?)").run(
      "legacy",
      "Legacy",
      JSON.stringify(legacyCard),
      JSON.stringify({ via: "file" }),
    )
    db.query("insert into pack(id,name,json) values(?,?,?)").run(
      "legacy-pack",
      "Legacy Pack",
      JSON.stringify(legacyPackBody),
    )
    const seedAnchor = (kind: string, entityId: string, value: unknown) => {
      const body = canonicalJson(value)
      const hash = hashUtf8(body)
      db.query("insert or ignore into blob values(?,'utf8',?,?,0)").run(hash, body, Buffer.byteLength(body))
      db.query("insert into checkpoint(kind,entity_id,hash,origin_edited,updated_at) values(?,?,?,0,null)").run(
        kind,
        entityId,
        hash,
      )
    }
    seedAnchor("card", "legacy", legacyCard)
    seedAnchor("pack", "legacy-pack", legacyPack)
    db.query("insert into story(id,card,head,next,updated) values(1,'legacy',0,1,1)").run()
    db.query("insert into node(story,id,parent,json) values(1,0,null,?)").run(
      JSON.stringify({
        id: 0,
        parent: null,
        input: { text: "go" },
        read: [],
        deliveries: [],
        end: "end",
        reply: [{ type: "text", text: "prose" }],
        changes: [{ kind: "replace", product: "scene", value: {} }],
        answers: { q: "a" },
        adjust: [{ path: "hp", set: 2 }],
        opening: [{ path: "hp", set: 5 }],
        passageSeed: 1,
        recordTargets: ["scene"],
        products: { aside: "A" },
        opportunities: [{ id: "e", layer: 1, text: "x" }],
        beats: [],
        brief: { must: [], may: [] },
        fired: [],
        violated: [],
      }),
    )
    db.exec("alter table story drop column policy; alter table story drop column budget; pragma user_version = 23")
    db.close()

    const data = open(file)
    try {
      const lib = library({ data })
      const card = lib.cards.get(CardId.make("legacy")) as Record<string, unknown>
      assert.equal("rules" in card, false)
      assert.equal("products" in card, false)
      assert.deepEqual(card.over, { path: "hp", op: "lte", value: 0 })
      assert.deepEqual(card.greetings, [{ text: "Hi" }])
      assert.deepEqual(card.passages, [{ when: { all: [] }, text: "Next.", boundary: true }])
      assert.deepEqual(card.media, {
        illustrations: [{ theater: "scene" }],
        bgm: { theater: "bgm" },
      })
      assert.deepEqual(card.theaters, [
        {
          id: "options",
          text: "Next.",
          schema: { type: "array", items: { type: "string" }, maxItems: 3 },
          when: { all: [] },
          surface: "composer",
          on: true,
        },
        {
          id: "cast",
          text: "Cast.",
          schema: {
            type: "array",
            items: {
              type: "object",
              properties: { name: { type: "string" }, role: { type: "string", "x-catalog": "roles" } },
              required: ["name", "role"],
              additionalProperties: false,
            },
            maxItems: 5,
          },
        },
        {
          id: "status",
          text: "Status.",
          schema: {
            type: "object",
            properties: {
              n: { type: "integer" },
              ok: { type: "boolean" },
              mood: { type: "string", enum: ["a", "b"] },
            },
            required: ["n", "ok", "mood"],
            additionalProperties: false,
          },
        },
        { id: "aside", text: "Aside." },
        { id: "short", text: "Short.", schema: { type: "string", maxLength: 120 } },
      ])
      const pack = data.packs.get("legacy-pack")!
      assert.equal("products" in pack, false)
      assert.deepEqual(pack.theaters, [{ id: "gossip", text: "Gossip." }])
      assert.equal(lib.checkpoints.get("card", "legacy").standing.status, "clean")
      assert.equal(lib.checkpoints.get("pack", "legacy-pack").standing.status, "clean")

      const node = data.store<Record<string, unknown> & L.Noded>(StoryId.make(1)).read()!.nodes[0]
      for (const oldKey of [
        "changes",
        "answers",
        "adjust",
        "opening",
        "passageSeed",
        "recordTargets",
        "products",
        "opportunities",
        "beats",
        "brief",
        "fired",
        "violated",
      ])
        assert.equal(oldKey in node, false, oldKey)
      for (const gone of ["patches", "events", "record", "end"]) assert.equal(gone in node, false, gone)
      assert.deepEqual(node["theaters"], { aside: "A" })

      const row = data.cards.list().find((c) => c.id === "legacy")
      assert.equal(row?.facets?.theaters, true)
    } finally {
      data.close()
    }
    const raw = new Database(file, { readonly: true })
    assert.equal(raw.query("pragma user_version").values()[0][0], 33)
    raw.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("provider cacheTtl migrates cleanly to cache in user_version 27", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-cache-mig-"))
  const file = join(dir, "tavern.db")
  try {
    const seed = open(file)
    seed.close()
    const raw = new Database(file)
    raw.exec("alter table story drop column policy; alter table story drop column budget; pragma user_version = 26")
    raw.query("insert into provider (id, name, json) values (?, ?, ?)").run(
      "p-1h",
      "One Hour",
      JSON.stringify({
        enabled: true,
        defaultFormat: "anthropic",
        endpoints: { anthropic: { url: "https://api.anthropic.com" } },
        cacheTtl: "1h",
        models: [],
      }),
    )
    raw.query("insert into provider (id, name, json) values (?, ?, ?)").run(
      "p-bare",
      "Bare",
      JSON.stringify({
        enabled: true,
        defaultFormat: "gemini",
        endpoints: { gemini: { url: "https://generativelanguage.googleapis.com" } },
        models: [],
      }),
    )
    raw.close()

    const upgraded = open(file)
    try {
      const list = upgraded.providers.list()
      const oneHour = list.find((p) => p.id === "p-1h")
      const bare = list.find((p) => p.id === "p-bare")
      assert.equal(oneHour?.cache, "1h")
      assert.equal("cacheTtl" in (oneHour as Record<string, unknown>), false)
      assert.equal(bare?.cache, undefined)
    } finally {
      upgraded.close()
    }
    const check = new Database(file, { readonly: true })
    assert.equal(check.query("pragma user_version").values()[0][0], 33)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
