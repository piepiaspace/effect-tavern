// The logbook's file: `<data>/log/turns.jsonl`, one JSON line per finished turn, appended. At about 2 MB it moves to
// `turns.1.jsonl` (the one before it goes), keeping two files. A single turn is written whole and can exceed the
// rotation size when a failed request is large. A directory that cannot be written fails nothing: `broken` hears it once and the file is off for the life of the process.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

const LIMIT = 2 * 1024 * 1024

/** A line of the file: one finished action. `tavern inspect` reads it back (inspect/log.ts). */
export interface TurnRecord {
  readonly at: string
  readonly story: number
  readonly action: string
  readonly end: string
  readonly ms: number
  readonly node?: number
  readonly phase?: string
  readonly usage: object
  readonly calls: readonly TurnRecordCall[]
  /** What failed: its facts, or the failed attempt that holds them (`attempt`, its number). */
  readonly fault?: object
  readonly failedAttempts?: readonly TurnRecordAttempt[]
}
export interface TurnRecordCall {
  readonly phase: string
  readonly product?: string
  readonly via?: string
  readonly model?: string
  readonly ms: number
  readonly usage: object
  readonly fault?: object
}
export interface TurnRecordAttempt {
  readonly phase: string
  readonly model: string
  readonly attempt: number
  readonly url: string
  readonly requestBody?: string
  readonly status?: number
  readonly ms: number
  readonly requestId?: string
  readonly body?: string
  readonly error: string
}

export const turnsFile = (dir: string, broken: (error: unknown) => void, limit = LIMIT) => {
  const file = join(dir, "turns.jsonl")
  let size = 0
  let off = false
  const fail = (e: unknown) => {
    off = true
    broken(e)
  }
  try {
    mkdirSync(dir, { recursive: true })
    try {
      size = statSync(file).size
    } catch {
      size = 0 // none yet
    }
  } catch (e) {
    fail(e)
  }
  return {
    add: (value: TurnRecord) => {
      if (off) return
      try {
        const line = `${JSON.stringify(value)}\n`
        const bytes = Buffer.byteLength(line)
        if (size > 0 && size + bytes > limit) {
          renameSync(file, join(dir, "turns.1.jsonl"))
          size = 0
        }
        appendFileSync(file, line)
        size += bytes
      } catch (e) {
        fail(e)
      }
    },
  }
}
