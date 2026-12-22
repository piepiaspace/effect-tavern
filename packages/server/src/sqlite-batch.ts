import { InvalidRequest } from "./errors.ts"
// The page's Database implements batch over /__db. Bun executes the same steps on its local connection.
import type { Database } from "bun:sqlite"

type Param = string | number | null
export interface Step {
  sql: string
  required?: string
  params?: Param[]
  mode: "run" | "exec" | "rows"
}
export const run = (sql: string, ...params: Param[]): Step => ({ mode: "run", sql, params })

export const rows = (sql: string, ...params: Param[]): Step => ({ mode: "rows", sql, params })

export const requireRow = (message: string, sql: string, ...params: Param[]): Step => ({
  ...rows(sql, ...params),
  required: message,
})

export type BatchDatabase =
  | Database
  | {
      batch(steps: Step[]): unknown[]
      readBatch?(steps: Step[]): unknown[]
    }

const execStep = (db: Database, step: Step): unknown => {
  if (step.mode === "exec") return db.exec(step.sql, step.params ?? [])
  const q = db.query(step.sql)
  if (step.mode === "run") return q.run(...(step.params ?? []))
  const values = q.values(...(step.params ?? []))
  if (step.required && !values.length) throw new InvalidRequest({ message: step.required })
  return { columns: q.columnNames, rows: values }
}

/** Write batch: always acquires an immediate write transaction (`BEGIN IMMEDIATE`) so mutations and
 *  `DELETE ... RETURNING` queries never race or downgrade to a read lock. */
export function batch(db: BatchDatabase, steps: Step[]): unknown[] {
  if ("batch" in db) return db.batch(steps)
  return db.transaction(() => steps.map((step) => execStep(db, step))).immediate()
}

/** Explicit read-only batch: single-step runs directly without a transaction wrapper; multi-step uses a deferred
 *  read transaction (`BEGIN DEFERRED`) for snapshot consistency without acquiring the write lock. Never pass
 *  write statements (including `DELETE ... RETURNING`) here. */
export function readBatch(db: BatchDatabase, steps: Step[]): unknown[] {
  if (!steps.length) return []
  if ("readBatch" in db && typeof db.readBatch === "function") return db.readBatch(steps)
  if ("batch" in db) return db.batch(steps)
  if (steps.length === 1) return [execStep(db, steps[0])]
  return db.transaction(() => steps.map((step) => execStep(db, step))).deferred()
}
