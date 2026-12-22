// RFC 9110 §13.1.2 `If-None-Match` weak comparison helper shared by all HTTP routes (API, static dist, media).

const stripWeak = (tag: string): string => {
  const trimmed = tag.trim()
  return trimmed.startsWith("W/") ? trimmed.slice(2) : trimmed
}

/** Split a comma-separated `If-None-Match` header into entity-tag items without splitting commas inside quotes. */
const splitEntityTags = (header: string): string[] => {
  const out: string[] = []
  let start = 0
  let inQuotes = false
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]
    if (ch === '"') inQuotes = !inQuotes
    else if (ch === "," && !inQuotes) {
      out.push(header.slice(start, i))
      start = i + 1
    }
  }
  out.push(header.slice(start))
  return out
}

/** Whether `If-None-Match` matches `etag` under RFC 9110 §13.1.2 weak comparison (`*`, `W/` weak tags, and lists). */
export const ifNoneMatchMatches = (header: string | null | undefined, etag: string): boolean => {
  if (!header) return false
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = stripWeak(etag)
  for (const part of splitEntityTags(trimmed)) {
    const tag = part.trim()
    if (tag === "*" || stripWeak(tag) === target) return true
  }
  return false
}
