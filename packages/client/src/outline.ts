// A JSON value as an indented outline a person reads (#352): keys and values without braces, quotes or commas, a text
// of several lines under its key as it was written. The agent trace shows a tool's input and output this way instead of
// as JSON. It reads like YAML and is highlighted as YAML, and it is for reading only: nothing parses it back.
const scalar = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v))
const empty = (v: unknown): string | undefined =>
  Array.isArray(v) ? (v.length ? undefined : "[]") : Object.keys(v as object).length ? undefined : "{}"
const nested = (v: unknown): v is object => v !== null && typeof v === "object"

const put = (out: string[], lead: string, pad: string, v: unknown): void => {
  if (nested(v)) {
    const none = empty(v)
    if (none) out.push(`${lead} ${none}`)
    else {
      out.push(lead)
      walk(out, v, pad + "  ")
    }
  } else if (typeof v === "string" && v.includes("\n")) {
    out.push(`${lead} |`)
    for (const line of v.split("\n")) out.push(line ? `${pad}  ${line}` : "")
  } else out.push(`${lead} ${scalar(v)}`)
}

const walk = (out: string[], v: object, pad: string): void => {
  if (Array.isArray(v)) {
    for (const item of v) {
      if (nested(item) && !Array.isArray(item) && !empty(item)) {
        // an object in a list starts on the dash's own line, the rest of its keys under the first
        const at = out.length
        walk(out, item, pad + "  ")
        out[at] = `${pad}- ${out[at].slice(pad.length + 2)}`
      } else put(out, `${pad}-`, pad, item)
    }
    return
  }
  for (const [key, value] of Object.entries(v)) put(out, `${pad}${key}:`, pad, value)
}

export const outline = (v: unknown): string => {
  if (!nested(v)) return scalar(v)
  const none = empty(v)
  if (none) return none
  const out: string[] = []
  walk(out, v, "")
  return out.join("\n")
}
