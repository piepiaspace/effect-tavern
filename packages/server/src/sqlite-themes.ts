import {
  type AppearancePrefs,
  DEFAULT_APPEARANCE,
  isDefaultAppearance,
  nearestPresetKey,
  type PresetPapers,
  resolveAppearance,
} from "@effect-tavern/runtime/src/theme.ts"
import type { Database } from "bun:sqlite"

/** One row, and none while the player keeps the default. */
export const APPEARANCE_TABLE_SQL =
  "create table if not exists appearance (id integer primary key check (id = 1), json text not null)"

export const appearanceStore = (db: Database) => {
  const get = (): AppearancePrefs => {
    const row = db.query("select json from appearance where id = 1").get() as { json: string } | null
    return row ? resolveAppearance(JSON.parse(row.json) as Partial<AppearancePrefs>) : DEFAULT_APPEARANCE
  }
  const put = (prefs: AppearancePrefs): AppearancePrefs => {
    const next = resolveAppearance(prefs)
    if (isDefaultAppearance(next)) db.query("delete from appearance where id = 1").run()
    else db.query("insert or replace into appearance (id, json) values (1, ?)").run(JSON.stringify(next))
    return next
  }
  return { get, put }
}

/** v49 -> v50: saved themes give way to the built-in papers. The theme in force keeps its reading typography and takes
 *  the paper that looks closest to its own. */
export const migrateAppearance = (db: Database) => {
  db.exec(APPEARANCE_TABLE_SQL)
  const themed = db.query("select name from sqlite_master where type = 'table' and name = 'theme_default'").get()
  if (!themed) return
  const active = db.query("select t.json from theme_default d join theme t on t.id = d.theme where d.id = 1").get() as {
    json: string
  } | null
  if (active) {
    const { light, dark, typography } = JSON.parse(active.json) as PresetPapers & {
      typography?: Partial<AppearancePrefs>
    }
    appearanceStore(db).put(resolveAppearance({ ...typography, preset: nearestPresetKey(light.paper, dark.paper) }))
  }
  db.exec("drop table theme_default; drop table if exists theme")
}
