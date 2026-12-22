// RFC 9110 §13.1.2 `If-None-Match` weak comparison helper shared by version-reliable HTTP routes.

const stripWeak = (tag: string): string => {
  const trimmed = tag.trim()
  return trimmed.startsWith("W/") || trimmed.startsWith("w/") ? trimmed.slice(2) : trimmed
}

/** Whether `If-None-Match` matches `etag` under HTTP weak comparison (handles `*`, weak `W/` tags, and lists). */
export const ifNoneMatchMatches = (header: string | undefined, etag: string): boolean => {
  if (!header) return false
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = stripWeak(etag)
  for (const part of trimmed.split(",")) {
    if (stripWeak(part) === target) return true
  }
  return false
}
