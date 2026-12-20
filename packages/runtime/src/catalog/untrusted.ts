// Text from outside the tavern on its way to a model or a stored snapshot: an upstream's error body, a gateway's message,
// a value a write would replace. Two layers mask credentials (a field named like one, then a value shaped like one,
// wherever it sits), forged boundary tags are defanged (a relay's 400 body must not open a `<system>` block in the
// diagnosing model's context), and an upstream's body is cut to a bounded excerpt. The write guard of M3 reads the same
// detection: a write whose new or replaced value holds credential material is refused, so neither a receipt's snapshot
// nor an undo ever carries or clobbers a key. Browser-safe.
import { Schema } from "effect"

const MASK = "****"

/** A field whose name says it holds a credential: `authorization`, `apiKey`, `x-api-key`, `token`, `secret`... */
const CREDENTIAL_KEY =
  /^(?:.*[-_.])?(?:authorization|auth|api[-_]?key|apikey|key|access[-_]?key|secret[-_]?key|token|access[-_]?token|refresh[-_]?token|id[-_]?token|secret|client[-_]?secret|password|passwd|pwd|cookie|set[-_]?cookie|session|credentials?|bearer|private[-_]?key)$/i

export const isCredentialKey = (key: string): boolean => CREDENTIAL_KEY.test(key)

/** Values shaped like credentials, wherever they sit (each keeps its first characters so a reader sees which kind). */
const PATTERNS: readonly [RegExp, string][] = [
  // provider key prefixes: OpenAI, Anthropic, Google, Groq, xAI, GitHub, Slack, generic `key-`
  [
    /\b(sk-ant-|sk-proj-|sk-|sk_|rk_|AIza|gsk_|xai-|ghp_|gho_|ghs_|github_pat_|xox[abpr]-|key-)[A-Za-z0-9_\-*]{6,}/g,
    `$1${MASK}`,
  ],
  [/\b(bearer|basic)(\s+)[A-Za-z0-9._~+/=-]{6,}/gi, `$1$2${MASK}`],
  // a header line or a JSON-ish pair whose name is a credential's
  [
    /((?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie)"?\s*[:=]\s*"?)[^\s",;}]{4,}/gi,
    `$1${MASK}`,
  ],
  [/([?&](?:key|api_key|apikey|token|access_token|sig|signature)=)[^&\s"'#]+/gi, `$1${MASK}`],
  // a URL's user:password@
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${MASK}@`],
  // a JSON Web Token
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK],
]

/** The pattern layer over free text. */
export const maskText = (text: string): string => PATTERNS.reduce((s, [re, to]) => s.replace(re, to), text)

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

const encoder = new TextEncoder()

/** At most `maxBytes` of UTF-8: the head kept whole to a character, and a marker saying how much was cut. */
export const excerpt = (text: string, maxBytes: number): string => {
  const total = encoder.encode(text).byteLength
  if (total <= maxBytes) return text
  const marker = ` …[cut, ${total} bytes in all]`
  const budget = maxBytes - encoder.encode(marker).byteLength
  let used = 0
  let end = 0
  for (const ch of text) {
    const n = encoder.encode(ch).byteLength
    if (used + n > budget) break
    used += n
    end += ch.length
  }
  return text.slice(0, end) + marker
}

/** The excerpt an upstream's error body is kept to (4 KiB, the incident's wire error). */
export const WIRE_ERROR_BYTES = 4 * 1024

/** Untrusted text made fit for a model: credentials masked (keys where it is JSON, patterns everywhere), boundary tags
 *  defanged, and cut to `maxBytes` (the wire error's 4 KiB unless said). */
export const untrustedForModel = (text: string, maxBytes: number = WIRE_ERROR_BYTES): string =>
  excerpt(defang(maskBody(text)), maxBytes)

/** Where a JSON value holds credential material: a credential-named field with a value, or a string shaped like one.
 *  Paths are dotted (`headers.authorization`, `keys[1]`), the root `$`. */
export const credentialPaths = (value: Schema.Json | undefined, at = "$"): string[] => {
  if (value === undefined || value === null || typeof value === "boolean" || typeof value === "number") return []
  if (typeof value === "string") return maskText(value) === value ? [] : [at]
  if (Array.isArray(value)) return value.flatMap((v, i) => credentialPaths(v, `${at}[${i}]`))
  return Object.entries(value).flatMap(([k, v]) => {
    const path = at === "$" ? k : `${at}.${k}`
    return isCredentialKey(k) && v !== null && v !== "" && typeof v !== "boolean" ? [path] : credentialPaths(v, path)
  })
}

/** The write guard's reading (M3): the places where a write would carry credential material in (its new value) or
 *  clobber it (the value it replaces at the same target). Empty: the write touches no credential. A write tool refuses
 *  any non-empty answer, so a receipt's before/after snapshots never hold a key and an undo never writes a masked one
 *  over the player's real one. */
export const credentialOverlap = (write: Schema.Json, before: Schema.Json | undefined): string[] => [
  ...credentialPaths(write).map((p) => `write ${p}`),
  ...credentialPaths(before).map((p) => `before ${p}`),
]
