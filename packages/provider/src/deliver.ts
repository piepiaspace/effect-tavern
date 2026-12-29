// The narrative delivery tool's meta: the name, description and `text` parameter description a `deliver: "tool"`
// call sends, and the decoder that reads its `text` out of streamed arguments. Pure (no ai-sdk, no node:*) so the browser
// client can import it by subpath to check a name as it is typed.

export const NARRATIVE_TOOL = "narrative" as const
export const NARRATIVE_TOOL_DESCRIPTION = "Deliver the complete scene narration."
export const NARRATIVE_PARAM_DESCRIPTION = "The full reply, nothing omitted."

/** A function name every vendor accepts: Anthropic `^[a-zA-Z0-9_-]{1,64}$`, OpenAI `^[a-zA-Z0-9_-]{1,64}$`, Gemini
 *  (starts with a letter or underscore, at most 64 of letters, digits, `_`, `-`). The intersection is this. */
export const TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/
export const isToolName = (name: string): boolean => TOOL_NAME_RE.test(name)

/** Plain words for why `name`, `what`'s, cannot be a tool name, or undefined when it can. */
export const toolNameProblem = (name: string, what = "delivery tool"): string | undefined =>
  isToolName(name)
    ? undefined
    : `the ${what} name ${JSON.stringify(name)} is not one every model accepts: it must start with a letter or ` +
      `an underscore, hold only letters, digits, "_" and "-", and be at most 64 characters (for example ` +
      `"${NARRATIVE_TOOL}" or "actual_content")`

/** Overrides for the delivery tool; an absent or blank field keeps the default. */
export interface DeliverTool {
  name?: string
  description?: string
  param?: string
}
export type ResolvedDeliverTool = Required<DeliverTool>

const filled = (v: string | undefined, fallback: string) => (v === undefined || v.trim() === "" ? fallback : v)

/** Fills the defaults. Does not check the name: see `toolNameProblem`. */
export const resolveDeliverTool = (meta?: DeliverTool): ResolvedDeliverTool => ({
  name: filled(meta?.name, NARRATIVE_TOOL),
  description: filled(meta?.description, NARRATIVE_TOOL_DESCRIPTION),
  param: filled(meta?.param, NARRATIVE_PARAM_DESCRIPTION),
})

const SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
}

const parseJsonKey = (raw: string): string => {
  try {
    return JSON.parse(raw)
  } catch {
    return raw.slice(1, -1)
  }
}

/** Pure incremental JSON prefix decoder for `{ "text": "..." }` tool arguments.
 *  Handles arbitrary chunk boundaries (including split `\n`, `\"`, `\\`, and `\uXXXX` + UTF-16 surrogate pairs),
 *  preceding keys/whitespace, sloppy raw control characters, and truncated/unclosed JSON on stop or `MAX_TOKENS`. */
export const narrativeDecoder = (field = "text"): ((delta: string) => string) => {
  let depth = 0
  let inStr = false
  let strEsc = false
  let expect: "key" | "colon" | "val" = "key"
  let keyRaw = ""
  let wantText = false
  let inText = false
  let textEsc: false | true | string = false
  let high: number | null = null
  let done = false

  return (delta: string): string => {
    if (done || delta.length === 0) return ""
    let out = ""
    const flush = () => {
      if (high !== null) {
        out += String.fromCharCode(high)
        high = null
      }
    }
    const emit = (code: number) => {
      if (high !== null) {
        if (code >= 0xdc00 && code <= 0xdfff) {
          out += String.fromCharCode(high, code)
          high = null
          return
        }
        flush()
      }
      if (code >= 0xd800 && code <= 0xdbff) high = code
      else out += String.fromCharCode(code)
    }

    for (let i = 0; i < delta.length; i++) {
      const ch = delta[i]
      if (inText) {
        if (typeof textEsc === "string") {
          if (/[0-9a-fA-F]/.test(ch)) {
            textEsc += ch
            if (textEsc.length === 4) {
              emit(Number.parseInt(textEsc, 16))
              textEsc = false
            }
          } else {
            flush()
            out += `\\u${textEsc}`
            textEsc = false
            i--
          }
        } else if (textEsc) {
          if (ch === "u") textEsc = ""
          else {
            flush()
            emit((SIMPLE_ESCAPES[ch] ?? ch).charCodeAt(0))
            textEsc = false
          }
        } else if (ch === '"') {
          flush()
          done = true
          break
        } else if (ch === "\\") {
          textEsc = true
        } else {
          emit(ch.charCodeAt(0))
        }
        continue
      }
      if (inStr) {
        if (depth === 1 && expect === "key") keyRaw += ch
        if (strEsc) strEsc = false
        else if (ch === "\\") strEsc = true
        else if (ch === '"') {
          inStr = false
          if (depth === 1 && expect === "key") {
            wantText = parseJsonKey(keyRaw) === field
            expect = "colon"
          } else if (depth === 1 && expect === "val") expect = "key"
        }
        continue
      }
      if (depth === 0) {
        if (ch === "{") {
          depth = 1
          expect = "key"
        }
        continue
      }
      if (depth === 1 && expect === "val") {
        if (ch === '"' && wantText) {
          inText = true
          continue
        }
        if (!/\s/.test(ch)) wantText = false
      }
      if (ch === '"') {
        inStr = true
        if (depth === 1 && expect === "key") keyRaw = '"'
      } else if (ch === "{" || ch === "[") {
        depth++
      } else if (ch === "}" || ch === "]") {
        depth--
        if (depth === 0) {
          done = true
          break
        }
        if (depth === 1) expect = "key"
      } else if (depth === 1) {
        if (ch === ":" && expect === "colon") expect = "val"
        else if (ch === ",") expect = "key"
      }
    }
    return out
  }
}
