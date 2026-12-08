import { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Theme, ThemeConfig } from "@effect-tavern/runtime/src/theme.ts"
import type { Database } from "bun:sqlite"
import { batch, rows, run, type Step } from "./sqlite-batch.ts"
import { objects } from "./sqlite-view.ts"

type Row = Record<string, unknown>

export const THEME_TABLES_SQL =
  "create table if not exists theme (id text primary key, name text not null, json text not null); create table if not exists theme_default (id integer primary key check (id = 1), theme text not null)"

const themeListMarkedSql =
  "select t.id, t.name, t.json, case when d.theme = t.id then 1 else 0 end as is_default from theme t left join theme_default d on d.id = 1 order by t.name, t.id"

const themeRow = (r: Row): Theme => ({
  id: ThemeId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
  config: JSON.parse(r["json"] as string) as ThemeConfig,
})
const markedThemeRow = (r: Row): Theme => (r["is_default"] ? { ...themeRow(r), default: true } : themeRow(r))

export const themesStore = (db: Database) => {
  const listMarked = (): Theme[] => (db.query(themeListMarkedSql).all() as Row[]).map(markedThemeRow)
  return {
    listMarked,
    putAndList: ({ default: mark, ...t }: Theme): Theme[] => {
      const steps: Step[] = [
        run("insert or replace into theme (id, name, json) values (?, ?, ?)", t.id, t.name, JSON.stringify(t.config)),
      ]
      if (mark === true) steps.push(run("insert or replace into theme_default (id, theme) values (1, ?)", t.id))
      else if (mark === false) steps.push(run("delete from theme_default where id = 1 and theme = ?", t.id))
      return objects(batch(db, [...steps, rows(themeListMarkedSql)]).at(-1)).map(markedThemeRow)
    },
    delAndList: (id: string): Theme[] =>
      objects(
        batch(db, [
          run("delete from theme_default where theme = ?", id),
          run("delete from theme where id = ?", id),
          rows(themeListMarkedSql),
        ]).at(-1),
      ).map(markedThemeRow),
  }
}
