import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { fake } from "@effect-tavern/provider"
import {
  type AppearancePrefs,
  BUILTIN_THEMES,
  DEFAULT_APPEARANCE,
  type PresetPapers,
} from "@effect-tavern/runtime/src/theme.ts"
import { Database } from "bun:sqlite"
import { latest, upgrade } from "../src/sqlite-schema.ts"
import { appearanceStore } from "../src/sqlite-themes.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { openSqlite } from "../src/sqlite.ts"
import { withServer } from "./helpers.ts"
import { asV51 } from "./v34.ts"

const tables = (db: Database) =>
  db
    .query(
      "select name from sqlite_master where type = 'table' and name in ('appearance','theme','theme_default') order by name",
    )
    .values()
    .flat()
const rows = (db: Database) => db.query("select count(*) from appearance").values()[0][0]

test("the appearance is the default until set, kept in range, and holds no row once back on it", () => {
  const db = openSqlite(":memory:")
  assert.deepEqual(db.appearance.get(), DEFAULT_APPEARANCE)
  const next: AppearancePrefs = { preset: "sage", fontProse: "serif", proseSize: 18, proseLeading: 1.9 }
  assert.deepEqual(db.appearance.put(next), next)
  assert.deepEqual(db.appearance.get(), next)
  const clamped = { ...next, proseSize: 22, proseLeading: 1.4 }
  assert.deepEqual(db.appearance.put({ ...next, proseSize: 40, proseLeading: 1 }), clamped)
  assert.deepEqual(db.appearance.get(), clamped)
  db.close()

  const raw = new Database(":memory:")
  upgrade(raw, 0)
  const store = appearanceStore(raw)
  store.put(next)
  assert.equal(rows(raw), 1)
  assert.deepEqual(store.put(DEFAULT_APPEARANCE), DEFAULT_APPEARANCE)
  assert.equal(rows(raw), 0)
  assert.deepEqual(store.get(), DEFAULT_APPEARANCE)
  raw.close()
})

test("GET and PUT /appearance carry the whole of it, and an unknown paper is refused", async () => {
  const data = open(":memory:")
  try {
    await withServer(library({ data, model: () => fake(() => ({ text: "" })) }), async (base) => {
      const at = `${base}/appearance`
      const put = (body: unknown) =>
        fetch(at, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      assert.deepEqual(await (await fetch(at)).json(), DEFAULT_APPEARANCE)
      const next = { preset: "midnight", fontProse: "serif", proseSize: 20, proseLeading: 2 }
      assert.deepEqual(await (await put({ ...next, proseSize: 20.2 })).json(), next)
      assert.deepEqual(await (await fetch(at)).json(), next)
      assert.equal((await put({ ...next, preset: "neon" })).status, 400)
      assert.deepEqual(await (await fetch(at)).json(), next)
    })
  } finally {
    data.close()
  }
})

type Legacy = PresetPapers & { typography?: Partial<Omit<AppearancePrefs, "preset">> }
/** A v49 library holding saved themes, the first of them in force, brought to the latest. */
const upgraded = (...themes: Legacy[]) => {
  const db = new Database(":memory:")
  upgrade(db, 0)
  asV51(db)
  db.exec(`drop table appearance;
    create table theme (id text primary key, name text not null, json text not null);
    create table theme_default (id integer primary key check (id = 1), theme text not null);`)
  themes.forEach((config, i) =>
    db.query("insert into theme (id, name, json) values (?, ?, ?)").run(`t${i}`, `主题 ${i}`, JSON.stringify(config)),
  )
  if (themes.length) db.exec("insert into theme_default (id, theme) values (1, 't0')")
  db.exec("pragma user_version = 49")
  upgrade(db, 49)
  assert.equal(db.query("pragma user_version").values()[0][0], latest)
  assert.deepEqual(tables(db), ["appearance"])
  return db
}

test("v49 -> v50: a custom theme in force becomes its nearest paper, its typography kept", () => {
  const { light, dark } = BUILTIN_THEMES.parchment
  const db = upgraded(
    {
      light: { ...light, paper: { l: 0.93, c: 0.03, h: 80 } },
      dark: { ...dark, paper: { l: 0.22, c: 0.02, h: 60 } },
      typography: { fontProse: "serif", proseSize: 19, proseLeading: 2.05 },
    },
    BUILTIN_THEMES.slate,
  )
  assert.deepEqual(appearanceStore(db).get(), {
    preset: "parchment",
    fontProse: "serif",
    proseSize: 19,
    proseLeading: 2.05,
  })
  db.close()
})

test("v49 -> v50: typography set over the default colors stays on the default paper", () => {
  const db = upgraded({ ...BUILTIN_THEMES.default, typography: { proseSize: 18 } })
  assert.deepEqual(appearanceStore(db).get(), { ...DEFAULT_APPEARANCE, proseSize: 18 })
  db.close()
})

test("v49 -> v50: a library with no theme in force needs no row", () => {
  const db = upgraded()
  assert.equal(rows(db), 0)
  assert.deepEqual(appearanceStore(db).get(), DEFAULT_APPEARANCE)
  db.close()
})
