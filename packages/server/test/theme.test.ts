import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import { BUILTIN_THEMES } from "@effect-tavern/runtime/src/theme.ts"
import { openSqlite } from "../src/sqlite.ts"

test("sqlite themes table stores, marks default, updates, and deletes themes", () => {
  const db = openSqlite(":memory:")
  assert.deepEqual(db.themes.listMarked(), [])

  const a = ThemeId.make("warm", { disableChecks: true })
  const b = ThemeId.make("slate", { disableChecks: true })

  const list1 = db.themes.putAndList({ id: a, name: "暖纸", config: BUILTIN_THEMES[1].config, default: true })
  assert.equal(list1.length, 1)
  assert.equal(list1[0]?.id, a)
  assert.equal(list1[0]?.default, true)

  const list2 = db.themes.putAndList({ id: b, name: "青石", config: BUILTIN_THEMES[2].config, default: true })
  assert.equal(list2.length, 2)
  assert.equal(list2.find((x) => x.id === a)?.default, undefined)
  assert.equal(list2.find((x) => x.id === b)?.default, true)

  const list3 = db.themes.delAndList(b)
  assert.equal(list3.length, 1)
  assert.equal(
    list3.find((x) => x.default),
    undefined,
  )
  db.close()
})
