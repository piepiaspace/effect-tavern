// Text from outside the tavern on its way to a model or a stored snapshot: an upstream's error body, a gateway's message,
// a value a write would replace. Two layers mask credentials (a field named like one, then a value shaped like one,
// wherever it sits), forged boundary tags are defanged (a relay's 400 body must not open a `<system>` block in the
// diagnosing model's context), and an upstream's body is cut to a bounded excerpt. A write only refuses explicit
// credentials and credential fields, even when diagnostics would obscure more of the text.
import { hasCredential, mask as maskText } from "@effect-tavern/provider/src/fault.ts"
import type { Schema } from "effect"
import { truncateUtf8, utf8Bytes, utf8End } from "../context-engine/evidence.ts"

export { maskText }

const MASK = "****"

/** A field whose name says it holds a credential: `authorization`, `apiKey`, `x-api-key`, `token`, `secret`... */
const CREDENTIAL_KEY =
  /^(?:.*[-_.])?(?:authorization|auth|api[-_]?key|apikey|key|access[-_]?key|secret[-_]?key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|pwd|cookie|set[-_]?cookie|session|credentials?|bearer|private[-_]?key)$/i

export const isCredentialKey = (key: string): boolean => CREDENTIAL_KEY.test(key)

/** Both layers over a JSON value: a credential-named field's value masked whole, every other string by pattern. */
export const maskJson = (value: Schema.Json): Schema.Json => {
  if (typeof value === "string") return maskText(value)
  if (Array.isArray(value)) return value.map(maskJson)
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        isCredentialKey(k) && v !== null && v !== "" && typeof v !== "boolean" ? MASK : maskJson(v),
      ]),
    )
  return value
}

/** Free text that may be JSON (an error body): the key layer where it parses, the pattern layer everywhere. */
const maskBody = (text: string): string => {
  const trimmed = text.trim()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(maskJson(JSON.parse(trimmed) as Schema.Json))
    } catch {
      // not JSON after all: the pattern layer alone
    }
  }
  return maskText(text)
}

/** A tag that would read as a boundary of the model's own context (`<system>`, `</tool_result>`, `<|im_start|>`) or
 *  a chat template's marker (`[INST]`, `<<SYS>>`): its brackets swapped for look-alikes, so the text still reads and
 *  no longer parses as structure. Every tag is defanged, not a list of known ones: a forged boundary has no fixed name. */
export const defang = (text: string): string =>
  text
    .replace(/<\|([^|<>]{0,64})\|>/g, "‹|$1|›")
    .replace(/<(\/?[A-Za-z!?][^<>]{0,256})>/g, "‹$1›")
    .replace(/<<(\/?SYS)>>/gi, "‹‹$1››")
    .replace(/\[(\/?INST)\]/gi, "⟦$1⟧")

/** At most `maxBytes` of UTF-8: the head kept whole to a character, and a marker saying how much was cut. */
const excerpt = (text: string, maxBytes: number): string => {
  const total = utf8Bytes(text)
  if (total <= maxBytes) return text
  const marker = ` …[cut, ${total} bytes in all]`
  const budget = maxBytes - utf8Bytes(marker)
  if (budget < 0) return truncateUtf8(text, maxBytes).text
  return text.slice(0, utf8End(text, 0, budget)) + marker
}

/** The excerpt an upstream's error body is kept to (4 KiB, the incident's wire error). */
export const WIRE_ERROR_BYTES = 4 * 1024

/** Untrusted text made fit for a model: credentials masked (keys where it is JSON, patterns everywhere), boundary tags
 *  defanged, and cut to `maxBytes` (the wire error's 4 KiB unless said). */
export const untrustedForModel = (text: string, maxBytes: number = WIRE_ERROR_BYTES): string =>
  excerpt(defang(maskBody(text)), maxBytes)

/** Where a JSON value holds credential material: a credential-named field with a value, or a string shaped like one.
 *  Only providers have credential fields. Creative assets use names like door_key as ordinary identifiers.
 *  Paths are dotted (`headers.authorization`, `keys[1]`), the root `$`. */
const credentialPaths = (value: Schema.Json | undefined, fields: boolean, at = "$"): string[] => {
  if (value === undefined || value === null || typeof value === "boolean" || typeof value === "number") return []
  if (typeof value === "string") return hasCredential(value) ? [at] : []
  if (Array.isArray(value)) return value.flatMap((v, i) => credentialPaths(v, fields, `${at}[${i}]`))
  return Object.entries(value).flatMap(([k, v]) => {
    const path = at === "$" ? k : `${at}.${k}`
    return fields && isCredentialKey(k) && v !== null && v !== "" && typeof v !== "boolean"
      ? [path]
      : credentialPaths(v, fields, path)
  })
}

/** The write guard's reading (M3): the places where a write would carry credential material in (its new value) or
 *  clobber it (the value it replaces at the same target). Empty: the write touches no credential. A write tool refuses
 *  any non-empty answer, so a receipt's before/after snapshots never hold a key and an undo never writes a masked one
 *  over the player's real one. */
export const credentialOverlap = (write: Schema.Json, before: Schema.Json | undefined, fields = true): string[] => [
  ...credentialPaths(write, fields).map((p) => `write ${p}`),
  ...credentialPaths(before, fields).map((p) => `before ${p}`),
]
