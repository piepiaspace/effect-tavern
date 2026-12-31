import { Cause, Schema } from "effect"
// Error facts shared by the runtime, server and reader. A model error can carry a masked fault from the
// exchange observer. Otherwise readFault follows cause and the SDK retry wrapper's lastError (errors.length
// gives the attempt count). AI_APICallError supplies statusCode, responseHeaders and responseBody;
// AI_StreamProviderError can carry the provider event in data. A transport failure may have no HTTP status.
// Connection validation supplies its own code. An unrecognized exception retains its message and stack.
// This module also runs in the browser and reads the SDK error fields without importing provider drivers.
import { ProtocolConflict, ProtocolConflictItem } from "./protocol.ts"
import { ConnectionCode } from "./connection-errors.ts"

export const connectionCodes: Record<ConnectionCode, true> = {
  "provider-missing": true,
  "provider-disabled": true,
  "provider-no-model": true,
  "provider-no-endpoint": true,
  "provider-no-key": true,
  "url-empty": true,
  "url-invalid": true,
  "url-scheme": true,
  "url-credentials": true,
  "url-fragment": true,
  "url-query": true,
  "url-operation": true,
  "url-origin": true,
}

export const FaultCode = Schema.Union([ConnectionCode, Schema.Literals(["internal", "upstream", "protocol-conflict"])])
export type FaultCode = typeof FaultCode.Type
export const Fault = Schema.Struct({
  code: Schema.mutableKey(FaultCode),
  message: Schema.mutableKey(Schema.String),
  conflicts: Schema.optionalKey(Schema.Array(ProtocolConflictItem)),
  status: Schema.mutableKey(Schema.optional(Schema.Number)),
  reason: Schema.mutableKey(
    Schema.optional(
      Schema.Literals([
        "invalid-request",
        "unauthorized",
        "forbidden",
        "not-found",
        "rate-limited",
        "server",
        "timeout",
        "transport",
        "unknown",
      ]),
    ),
  ),
  retryAfter: Schema.mutableKey(Schema.optional(Schema.Number)),
  isRetryable: Schema.mutableKey(Schema.optional(Schema.Boolean)),
  requestId: Schema.mutableKey(Schema.optional(Schema.String)),
  body: Schema.mutableKey(Schema.optional(Schema.String)),
  attempts: Schema.mutableKey(Schema.optional(Schema.Number)),
  stack: Schema.mutableKey(Schema.optional(Schema.String)),
  model: Schema.mutableKey(Schema.optional(Schema.String)),
  format: Schema.mutableKey(Schema.optional(Schema.String)),
  host: Schema.mutableKey(Schema.optional(Schema.String)),
  url: Schema.mutableKey(Schema.optional(Schema.String)),
  errno: Schema.mutableKey(Schema.optional(Schema.String)),
})
export type Fault = typeof Fault.Type
export const FaultReason = Schema.Literals([
  "invalid-request",
  "unauthorized",
  "forbidden",
  "not-found",
  "rate-limited",
  "server",
  "timeout",
  "transport",
  "unknown",
])
export type FaultReason = typeof FaultReason.Type
const isFault = Schema.is(Fault)
export const isFaultCode = (code: unknown): code is FaultCode =>
  code === "protocol-conflict" ||
  code === "upstream" ||
  code === "internal" ||
  (typeof code === "string" && Object.hasOwn(connectionCodes, code))

const reasonOf = (status: number | undefined): FaultReason => {
  if (status === undefined) return "transport"
  if (status === 400 || status === 422) return "invalid-request"
  if (status === 401) return "unauthorized"
  if (status === 403) return "forbidden"
  if (status === 404) return "not-found"
  if (status === 408 || status === 504) return "timeout"
  if (status === 429) return "rate-limited"
  if (status >= 500) return "server"
  return "unknown"
}

const retryable = (reason: FaultReason) => ["rate-limited", "server", "timeout", "transport"].includes(reason)
const retryAfterOf = (headers: Fields): number | undefined => {
  const raw =
    typeof headers.get === "function" ? headers.get("retry-after") : (headers["retry-after"] ?? headers["Retry-After"])
  if (typeof raw !== "string") return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const date = Date.parse(raw)
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000)
}

/** What an answer's status and headers say of a failure; no status, that the connection itself failed. */
export const httpFacts = (
  status: number | undefined,
  headers: Fields = {},
): Pick<Fault, "reason" | "isRetryable" | "retryAfter"> => {
  const reason = reasonOf(status)
  const retryAfter = retryAfterOf(headers)
  return { reason, isRetryable: retryable(reason), ...(retryAfter !== undefined && { retryAfter }) }
}

const MASK = "****"

/** Explicit credentials. A write checks these signatures directly, independently of diagnostic redaction. */
const CREDENTIALS: readonly [RegExp, string][] = [
  [/((?:authorization|api-key)"?\s*[:=]\s*"?(?:(?:basic|bearer)\s+)?)[^\s",;}]+/gi, "$1****"],
  [/(cookie"?\s*[:=]\s*"?)[^\s",;=]+=[^\r\n"]*/gi, "$1****"],
  [/\b(sk-ant-|sk-proj-|sk-|sk_|rk_|AIza|gsk_|xai-|gh[pos]_|github_pat_|xox[abpr]-)[\w*-]{6,}/g, "$1****"],
  [/([?&](?:key|api_?key|token|access_token|sig(?:nature)?)=)[^&\s"'#]+/gi, `$1${MASK}`],
  // a URL's user:password@
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${MASK}@`],
  // a JSON Web Token
  [/\beyJ[\w-]{8,}(?:\.[\w-]{8,}){2}/g, MASK],
]

/** Fast prefix pre-filter covering all `CREDENTIALS` patterns and the bare Bearer/Basic fallback in `mask`. */
const MASK_PREFIX_RE =
  /authorization|api-key|cookie|sk[-_]|rk_|aiza|gsk_|xai-|gh[pos]_|github_pat_|xox[abpr]-|[?&](?:key|api_?key|token|access_token|sig(?:nature)?)=|:\/\/|eyj|(?:bearer|basic)\s/i

export const hasCredential = (text: string): boolean =>
  Boolean(text) && MASK_PREFIX_RE.test(text) && CREDENTIALS.some(([re]) => text.search(re) !== -1)

/** Diagnostic fragments may have lost the header name. Leave ordinary phrases like "basic training" alone. */
export const mask = (text: string): string => {
  if (!text || !MASK_PREFIX_RE.test(text)) return text
  return CREDENTIALS.reduce((s, [re, to]) => s.replace(re, to), text).replace(
    /\b((?:[Bb]earer|[Bb]asic|BEARER|BASIC)\s+)(?=[\w+~/-]{8})(?:[A-Za-z][a-z]*[A-Z]|[A-Za-z]*[\d_+/=~-])[\w.+~/-]*=*/g,
    "$1****",
  )
}

type Fields = Record<string, unknown>
const fields = (v: unknown): v is Fields => typeof v === "object" && v !== null

/** Follow the SDK's last attempt and explicit wrappers; never classify a gateway by its wording. */
export function* causes(error: unknown): Generator<Fields> {
  const seen = new Set<unknown>()
  while (fields(error) && !seen.has(error)) {
    seen.add(error)
    yield error
    error = error.lastError ?? error.cause
  }
}

export const rawError = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof Error) return value.message
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export const readFault = (error: unknown): Fault => {
  let original = error
  let attempts: number | undefined
  for (const cause of causes(error)) {
    if (cause instanceof Error) original = cause
    if (Array.isArray(cause.errors)) attempts ??= cause.errors.length
    if (isFault(cause.fault)) return { ...cause.fault, ...(attempts && { attempts }) }
    if (cause instanceof ProtocolConflict)
      return { code: cause.code, message: mask(cause.message), conflicts: cause.conflicts }
    if (typeof cause.code === "string" && Object.hasOwn(connectionCodes, cause.code))
      return { code: cause.code as ConnectionCode, message: mask(String(cause.message)) }
    if (cause.name === "AI_APICallError" || cause.name === "AI_StreamProviderError") {
      const body = cause.responseBody ?? cause.data
      const headers = fields(cause.responseHeaders) ? cause.responseHeaders : {}
      const id = headers["request-id"] ?? headers["x-request-id"]
      const status = typeof cause.statusCode === "number" ? cause.statusCode : undefined
      const url = typeof cause.url === "string" && cause.url ? mask(cause.url) : undefined
      return {
        code: "upstream",
        message: mask(rawError(cause.message ?? "")),
        ...(status !== undefined && { status }),
        ...httpFacts(status, headers),
        ...(body !== undefined && { body: mask(rawError(body)) }),
        ...(typeof id === "string" && { requestId: mask(id) }),
        ...(url !== undefined && { url }),
        ...(attempts && { attempts }),
      }
    }
  }
  return {
    code: "internal",
    message: mask(rawError(original)),
    ...(original instanceof Error && { stack: mask(original.stack ?? original.message) }),
  }
}

/** Retry only failures classified from transport facts, never from provider wording. */
export const isRetryable = (error: unknown): boolean => readFault(error).isRetryable ?? false

/** What a call spent, in tokens. */
export const Usage = Schema.Struct({
  input: Schema.mutableKey(Schema.Number),
  output: Schema.mutableKey(Schema.Number),
  cacheRead: Schema.mutableKey(Schema.Number),
  cacheWrite: Schema.mutableKey(Schema.Number),
  reasoning: Schema.optionalKey(Schema.mutableKey(Schema.Number)),
})
export type Usage = typeof Usage.Type

/** What a trace's requests were billed, summed: the usage of a run that was interrupted before it said. */
export const traceUsage = (trace: readonly { readonly usage?: Usage | undefined }[]): Usage =>
  trace.reduce<Usage>(
    (u, { usage: s }) => {
      if (!s) return u
      const reasoning = (u.reasoning ?? 0) + (s.reasoning ?? 0)
      return {
        input: u.input + s.input,
        output: u.output + s.output,
        cacheRead: u.cacheRead + s.cacheRead,
        cacheWrite: u.cacheWrite + s.cacheWrite,
        ...(reasoning ? { reasoning } : {}),
      }
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  )

/** A model call's failure: its message, what caused it, the masked fault the exchange observer read, what it spent, and
 *  the prose it had written when it broke. */
export class ModelError extends Schema.TaggedError<ModelError>()("tavern/ModelError", {
  message: Schema.String,
  cause: Schema.Defect({ excludeCause: true }),
  fault: Schema.optional(Fault),
  usage: Schema.optional(Usage),
  partial: Schema.optional(Schema.String),
}) {}
// tryPromise wraps the rejection in an UnknownError; the ai-sdk error underneath carries the provider's message.
export const modelError = (wrapped: unknown) => {
  const cause = Cause.isUnknownError(wrapped) ? wrapped.cause : wrapped
  if (cause instanceof ModelError) return cause
  return new ModelError({ message: cause instanceof Error ? cause.message : String(cause), cause })
}
