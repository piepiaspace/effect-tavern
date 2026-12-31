// Outbound request-body secret redaction and shared known-secret replacement.
//
// Two consumers share the known-secret helper:
//   - Diagnostic / external-tool redaction (`exchange.ts`, `external-mcp.ts`) replaces any known secret value verbatim.
//   - Outbound LLM request-body redaction (`connection.ts` / `decide.ts`) runs once at the HTTP exit:
//     1. Exact-matches known vault/header secrets (at least `MIN_OUTBOUND_SECRET_LENGTH` chars so placeholder keys like
//        "k" or "ollama" never corrupt prose) and replaces them with fixed `****`.
//     2. Matches a small set of unambiguous unvaulted key formats (e.g. `sk-ant-...`, `AIza...`) while skipping long
//        base64 runs and binary/signature JSON fields so images, attachments and thinking signatures stay byte-intact.
//
// Auth headers never pass through body redaction. Unchanged bodies return the original string verbatim, and redacted
// replacements use fixed `****`, preserving prompt cache stability. Browser-safe.

export const SECRET_MASK = "****"

/** Minimum length for exact-match known secrets inside outbound prompt bodies, so short local placeholder keys
 *  (e.g. "k", "none", "ollama") never corrupt roleplay prose. */
export const MIN_OUTBOUND_SECRET_LENGTH = 8

/** Extract sensitive header values (and bare tokens after `Bearer `) for redaction. */
export const headerSecrets = (headers?: Readonly<Record<string, string>>): string[] =>
  Object.entries(headers ?? {})
    .filter(([key]) => /(?:^|-)(?:authorization|key|token|secret|cookie)(?:$|-)/i.test(key))
    .flatMap(([, value]) => {
      const bare = value.replace(/^Bearer\s+/i, "")
      return bare === value ? [value] : [value, bare]
    })

/** Deduplicate and sort known secrets longest-first so shorter substrings never split longer secrets. */
const prepareSecrets = (secrets: Iterable<string | undefined>, minLength: number): string[] => {
  const unique = new Set<string>()
  for (const s of secrets) if (s && s.length >= minLength) unique.add(s)
  return [...unique].sort((a, b) => b.length - a.length)
}

/** Replace every known secret value in `text` with `mask` (default `****`). */
export const replaceKnownSecrets = (
  text: string,
  secrets: Iterable<string | undefined>,
  options?: { readonly mask?: string; readonly minLength?: number },
): string => {
  if (!text) return text
  const list = prepareSecrets(secrets, options?.minLength ?? 1)
  if (!list.length) return text
  const mask = options?.mask ?? SECRET_MASK
  let out = text
  for (const secret of list) if (out.includes(secret)) out = out.replaceAll(secret, mask)
  return out
}

/** Recursively replace known secret values across string keys and values of a JSON value. */
export const replaceKnownSecretsInJson = <T>(
  value: T,
  secrets: Iterable<string | undefined>,
  options?: { readonly mask?: string; readonly minLength?: number },
): T => {
  const list = prepareSecrets(secrets, options?.minLength ?? 1)
  if (!list.length) return value
  const mask = options?.mask ?? SECRET_MASK
  const clean = (text: string) => {
    let out = text
    for (const secret of list) if (out.includes(secret)) out = out.replaceAll(secret, mask)
    return out
  }
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return clean(v)
    if (Array.isArray(v)) return v.map(walk)
    if (v !== null && typeof v === "object")
      return Object.fromEntries(Object.entries(v).map(([k, item]) => [clean(k), walk(item)]))
    return v
  }
  return walk(value) as T
}

/** Lightweight literal-prefix pre-filter covering every branch of `COMBINED_SECRET_PATTERN`.
 *  Any string matching a secret pattern must contain one of these ASCII prefixes (which JSON.stringify never escapes),
 *  so non-matching bodies and string leaves skip both JSON parsing and full pattern matching. */
const SECRET_PREFIX_RE =
  /-----BEGIN |sk-(?:ant-|proj-|svcacct-|admin-|[A-Za-z0-9]{20})|[sS][kK]-[oO][rR]-[vV]1-|AIza|(?:gsk|hf)_|xai-|gh[pousr]_|github_pat_|xox[abprs]-|A[KS]IA|(?:sk|rk)_(?:live|test)_/

/** High-confidence unvaulted secret formats combined into a single alternation pass safe to scan over roleplay prose.
 *  Never matches generic words ("密码", "令牌", "sk-learn", "bearer", "token=...") or short strings. */
const COMBINED_SECRET_PATTERN = new RegExp(
  [
    // PEM private keys
    "-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[\\s\\S]*?-----END (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----",
    "(?<![A-Za-z0-9_+/-])(?:" +
      [
        // Anthropic API keys / OAuth / admin tokens
        "sk-ant-[A-Za-z0-9_-]{16,}",
        // OpenAI project / service-account / admin keys
        "sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}",
        // OpenRouter keys (case-insensitive)
        "[sS][kK]-[oO][rR]-[vV]1-[a-fA-F0-9]{32,}",
        // Classic OpenAI keys with T3BlbkFJ marker, or long pure-alnum sk- keys (no hyphens, so "sk-learn" never matches)
        "sk-(?:[A-Za-z0-9]{20,}T3BlbkFJ[A-Za-z0-9]{20,}|[A-Za-z0-9]{32,})",
        // Google / Gemini API keys
        "AIza[0-9A-Za-z_-]{30,}",
        // Groq / Hugging Face
        "(?:gsk|hf)_[A-Za-z0-9]{20,}",
        // xAI
        "xai-[A-Za-z0-9]{20,}",
        // GitHub tokens
        "gh[pousr]_[A-Za-z0-9]{20,}",
        "github_pat_[A-Za-z0-9_]{22,}",
        // Slack tokens
        "xox[abprs]-[A-Za-z0-9-]{20,}",
        // AWS access key IDs
        "(?:AKIA|ASIA)[0-9A-Z]{16}",
        // Stripe live/test keys
        "(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}",
      ].join("|") +
      ")(?![A-Za-z0-9_-])",
  ].join("|"),
  "g",
)

/** Long base64 blobs and data URIs skipped during pattern matching so binary payloads and signatures are never altered.
 *  Standard base64 `[A-Za-z0-9+/=]` has no `-` or `_`, so lengths >= 100 never collide with `sk-ant-...` / `AIza...`.
 *  Base64url runs of >= 256 chars exceed all real API key lengths while covering long URL-safe signatures/blobs. */
const BASE64_SKIP = /data:[^;,\s]+;base64,[A-Za-z0-9+/=_-]+|[A-Za-z0-9+/=]{100,}|[A-Za-z0-9+/=_-]{256,}/g

const applyPatterns = (slice: string): string => {
  if (!SECRET_PREFIX_RE.test(slice)) return slice
  COMBINED_SECRET_PATTERN.lastIndex = 0
  return slice.replace(COMBINED_SECRET_PATTERN, SECRET_MASK)
}

/** Replace high-confidence unvaulted secrets in plain text while leaving long base64 runs intact. */
export const redactSecretPatterns = (text: string): string => {
  if (!text || !SECRET_PREFIX_RE.test(text)) return text
  BASE64_SKIP.lastIndex = 0
  let match = BASE64_SKIP.exec(text)
  if (!match) return applyPatterns(text)
  let out = ""
  let cursor = 0
  let changed = false
  while (match) {
    if (match.index > cursor) {
      const slice = text.slice(cursor, match.index)
      const next = applyPatterns(slice)
      if (next !== slice) changed = true
      out += next
    }
    out += match[0]
    cursor = match.index + match[0].length
    match = BASE64_SKIP.exec(text)
  }
  if (cursor < text.length) {
    const slice = text.slice(cursor)
    const next = applyPatterns(slice)
    if (next !== slice) changed = true
    out += next
  }
  return changed ? out : text
}

/** Redact known vault secrets (min length 8) and high-confidence unvaulted patterns from outbound text. */
export const redactOutboundText = (text: string, secrets: Iterable<string | undefined>): string => {
  if (!text) return text
  const known = replaceKnownSecrets(text, secrets, { minLength: MIN_OUTBOUND_SECRET_LENGTH })
  return redactSecretPatterns(known)
}

/** JSON keys carrying opaque provider thinking signatures or encrypted reasoning blocks (never altered). */
const OPAQUE_SIGNATURE_KEYS = new Set(["signature", "thoughtSignature", "encrypted_content"])

/** Whether an object represents a binary media/attachment/redacted-thinking carrier whose `data` is opaque base64. */
const isOpaqueDataObject = (obj: Record<string, unknown>): boolean =>
  obj["type"] === "base64" ||
  obj["type"] === "redacted_thinking" ||
  "media_type" in obj ||
  "mimeType" in obj ||
  "mime_type" in obj ||
  (typeof obj["format"] === "string" && typeof obj["data"] === "string")

const isBase64DataUri = (s: string): boolean => /^data:[^;,\s]+;base64,[A-Za-z0-9+/=_-]+$/.test(s)

/** Whether `JSON.stringify(s)` escapes any character in `s` (quotes, backslash, ASCII control chars, or surrogates). */
const needsJsonEscape = (s: string): boolean => {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 34 || c === 92 || c < 32 || (c >= 0xd800 && c <= 0xdfff)) return true
  }
  return false
}

/** Redact an outbound model HTTP request body (JSON string, with plain-text fallback).
 *  Skips opaque binary/image/attachment payloads and thinking signatures, never modifies JSON structure,
 *  and returns the exact input string untouched when nothing needed redaction. */
export const redactOutboundBody = (body: string, secrets: Iterable<string | undefined>): string => {
  if (!body) return body
  const known = prepareSecrets(secrets, MIN_OUTBOUND_SECRET_LENGTH)
  const activeKnown: string[] = []
  for (const secret of known) {
    if (body.includes(secret)) {
      activeKnown.push(secret)
    } else if (needsJsonEscape(secret)) {
      const escaped = JSON.stringify(secret).slice(1, -1)
      if (escaped !== secret && body.includes(escaped)) activeKnown.push(secret)
    }
  }
  const hasPatternCandidate = SECRET_PREFIX_RE.test(body)
  if (activeKnown.length === 0 && !hasPatternCandidate) return body
  const redactString = (s: string): string => {
    if (!s || isBase64DataUri(s)) return s
    let out = s
    for (const secret of activeKnown) if (out.includes(secret)) out = out.replaceAll(secret, SECRET_MASK)
    return hasPatternCandidate ? redactSecretPatterns(out) : out
  }
  const trimmed = body.trimStart()
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return redactString(body)
    }
    let changed = false
    const walk = (node: unknown): unknown => {
      if (typeof node === "string") {
        const next = redactString(node)
        if (next !== node) changed = true
        return next
      }
      if (Array.isArray(node)) {
        let dirty = false
        const out = node.map((item) => {
          const next = walk(item)
          if (next !== item) dirty = true
          return next
        })
        return dirty ? out : node
      }
      if (node !== null && typeof node === "object") {
        const obj = node as Record<string, unknown>
        const skipData = isOpaqueDataObject(obj)
        let dirty = false
        let out: Record<string, unknown> | undefined
        for (const [key, value] of Object.entries(obj)) {
          const next = OPAQUE_SIGNATURE_KEYS.has(key) || (skipData && key === "data") ? value : walk(value)
          if (next !== value) {
            if (!dirty) {
              dirty = true
              out = { ...obj }
            }
            out![key] = next
          }
        }
        return dirty ? out! : node
      }
      return node
    }
    const next = walk(parsed)
    return changed ? JSON.stringify(next) : body
  }
  return redactString(body)
}
