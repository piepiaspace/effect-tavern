// What an inspected file holds is someone else's JSON, of any version: every read goes through here and answers
// `undefined` for what is not there. `at` names a field by the type that writes it, so a renamed field is a compile
// error here rather than a blank in a report; the type is erased, and nothing of the runtime is loaded.
import { Buffer } from "node:buffer"

export type Obj = Record<string, unknown>

export const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)

export function at<T>(o: Obj, key: keyof T & string): unknown {
  return o[key]
}

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)
export const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined)

export const objs = (v: unknown): Obj[] => {
  const out: Obj[] = []
  if (Array.isArray(v)) for (const x of v as unknown[]) if (isObj(x)) out.push(x)
  return out
}

export const json = (v: unknown): string => (v === undefined ? "" : JSON.stringify(v))
/** A value as text: a string as it is, anything else its JSON. */
export const textOf = (v: unknown): string => (typeof v === "string" ? v : json(v))
export const bytesOf = (s: string): number => Buffer.byteLength(s, "utf8")
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** A text as a report carries it: whole, or its first characters with `cut` set. `chars` is always the whole's. */
export interface Cut {
  text: string
  chars: number
  cut: boolean
}
export const TEXT_CHARS = 1200
/** `most` 0: no limit. Never ends on half a character. */
export const cut = (text: string, most: number): Cut => {
  if (most === 0 || text.length <= most) return { text, chars: text.length, cut: false }
  const last = text.charCodeAt(most - 1)
  return { text: text.slice(0, last >= 0xd800 && last <= 0xdbff ? most - 1 : most), chars: text.length, cut: true }
}

/** Why a file or a request could not be answered. `inspect-usage`: the command line is wrong or incomplete (exit 2). */
export type RefusalCode = "no-file" | "file-unreadable" | "not-in-file" | "inspect-usage"
/** Thrown, never an `Error`: both entries word it, and neither has a use for its stack. */
export class Refusal {
  readonly code: RefusalCode
  readonly message: string
  constructor(code: RefusalCode, message: string) {
    this.code = code
    this.message = message
  }
}
