// bun:sqlite as far as the server's data.ts uses it (exec, query → all/get/run/values, close), on the app's SQLite in
// Go (db.go): one synchronous XMLHttpRequest per call, so data.ts stays synchronous. Android's web view gives the host
// no request body, and MyGo's own script (bodyScript of its WebWindow.kt) leaves synchronous requests alone, so the body
// goes ahead over its bridge as that script sends one, a NUL, "b", the id, ":" and the base64, and the request names the
// id in X-MyGo-Body; the host waits for the body there. android_body_test.go holds the MyGo of go.mod to this.
import { InvalidRequest } from "../../server/src/errors.ts"
import { toBase64 } from "./base64.ts"

type Param = string | number | bigint | null | boolean
const android = (globalThis as { mygoAndroid?: { postMessage(text: string): void } }).mygoAndroid
const encoder = new TextEncoder()

type Step = { sql: string; required?: string; params?: Param[]; mode: "exec" | "run" | "rows" }
const call = (body: Step | { mode: "batch" | "read-batch"; steps: Step[] }): any => {
  const x = new XMLHttpRequest()
  x.open("POST", "/__db", false)
  x.setRequestHeader("Content-Type", "application/json")
  const text = JSON.stringify(body, (_k, v) =>
    typeof v === "bigint" ? Number(v) : typeof v === "boolean" ? Number(v) : v,
  )
  if (android) {
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2)
    android.postMessage(`\u0000b${id}:${toBase64(encoder.encode(text))}`)
    x.setRequestHeader("X-MyGo-Body", id)
    x.send()
  } else x.send(text)
  if (x.status !== 200) {
    let error = x.responseText || `/__db ${x.status}`
    let code: unknown
    try {
      const failure = JSON.parse(x.responseText)
      error = failure.error ?? error
      code = failure.code
    } catch {}
    if (code === "required-row") throw new InvalidRequest({ message: error })
    throw new Error(error)
  }
  return JSON.parse(x.responseText)
}

const rowObjects = (columns: string[], rows: unknown[][]): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const obj: Record<string, unknown> = {}
    for (let j = 0; j < columns.length; j++) obj[columns[j]] = r[j]
    out.push(obj)
  }
  return out
}

class Statement {
  constructor(private sql: string) {}
  private rows(p: Param[]): { columns: string[]; rows: unknown[][] } {
    return call({ sql: this.sql, params: p, mode: "rows" })
  }
  all = (...p: Param[]) => {
    const { columns, rows } = this.rows(p)
    return rowObjects(columns, rows)
  }
  get = (...p: Param[]) => this.all(...p)[0] ?? null
  values = (...p: Param[]) => this.rows(p).rows
  run = (...p: Param[]) => call({ sql: this.sql, params: p, mode: "run" })
}

export class Database {
  // The file is Go's. A page that went away inside a transaction (reloaded, its process killed) left Go's one
  // connection in it: a new page starts by ending it.
  constructor(_file: string, _o?: unknown) {
    try {
      call({ sql: "rollback", mode: "exec" })
    } catch {
      // no transaction was open
    }
  }
  exec(sql: string) {
    call({ sql, mode: "exec" })
  }
  batch(steps: Step[]) {
    return call({ mode: "batch", steps }).results
  }
  readBatch(steps: Step[]) {
    return steps.length ? call({ mode: "read-batch", steps }).results : []
  }
  query(sql: string) {
    return new Statement(sql)
  }
  close() {}
}
