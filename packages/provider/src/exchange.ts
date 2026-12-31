// One observer belongs to one stage invocation. The SDK can retry a fetch, and tools can run further steps.
import type { Fetch } from "./connection.ts"
import { causes, httpFacts, mask, rawError, readFault, type Fault } from "./fault.ts"
import { headerSecrets, MIN_OUTBOUND_SECRET_LENGTH, replaceKnownSecrets } from "./redact.ts"

export type Exchange =
  | { kind: "request"; url: string; body?: string }
  | { kind: "response"; status?: number; ms: number; requestId?: string; body?: string; error?: string }
export type OnExchange = (event: Exchange, model: string, request?: object) => void

export function observe(
  onExchange: OnExchange,
  model: string,
  credential: string,
  headers?: Record<string, string>,
  extraSecrets?: () => readonly string[],
  format?: string,
) {
  const fixedCredentials = [credential, ...headerSecrets(headers)]
  const emit = (event: Exchange) => {
    try {
      onExchange(event, model, request)
    } catch {
      /* An observer cannot change a model call. */
    }
  }
  const allSecrets = () => (extraSecrets ? [...fixedCredentials, ...extraSecrets()] : fixedCredentials)
  const clean = (text: string) => mask(replaceKnownSecrets(text, allSecrets()))
  const cleanRedactedBody = (text: string) => {
    const shortSecrets = allSecrets().filter((s) => s.length > 0 && s.length < MIN_OUTBOUND_SECRET_LENGTH)
    return mask(shortSecrets.length ? replaceKnownSecrets(text, shortSecrets) : text)
  }
  let request: object = {}
  let at = 0
  let status: number | undefined
  let headersBack: Record<string, string> = {}
  let requestId: string | undefined
  let lastUrl: string | undefined
  let active = false
  let fault: Fault | undefined
  const finish = (body?: string, error?: string) => {
    if (!active) return
    active = false
    emit({
      kind: "response",
      status,
      requestId,
      ms: Math.round(performance.now() - at),
      ...(body !== undefined && { body: clean(body) }),
      ...(error !== undefined && { error: clean(error) }),
    })
  }
  const fail = (e: unknown, partial?: string, raw?: unknown) => {
    if (active) {
      const f = readFault(e)
      const explicit =
        typeof e === "object" &&
        e !== null &&
        "fault" in e &&
        typeof (e as { fault?: { message?: unknown } }).fault?.message === "string"
      const origin = explicit ? undefined : Array.from(causes(e)).at(-1)
      const errno = typeof origin?.code === "string" && raw === undefined ? clean(origin.code) : undefined
      const message = clean(typeof origin?.message === "string" ? origin.message : f.message)
      // the errno once: a message that already opens with it (Bun's `ECONNRESET: The socket …`) stands alone
      const coded = errno && !message.startsWith(errno) ? `${errno} ${message}` : message
      const error = clean(raw === undefined ? (f.body ?? coded) : rawError(raw))
      // a refusal or a connection that failed says what it is; a reply that broke off after its 200, only as its error does
      const { reason, isRetryable } = f
      const facts =
        status === undefined || status >= 400
          ? httpFacts(status, headersBack)
          : { ...(reason && { reason, isRetryable }) }
      fault = {
        code: "upstream",
        message,
        body: error,
        status,
        ...facts,
        requestId,
        model,
        ...(format && { format }),
        ...(lastUrl && { url: lastUrl }),
        ...(errno && { errno }),
      }
      finish(partial, error)
    }
    return fault
  }
  const wrap =
    (inner: Fetch, options?: { readonly bodyRedacted?: boolean }): Fetch =>
    async (input, init) => {
      request = {}
      active = true
      at = performance.now()
      status = undefined
      headersBack = {}
      requestId = undefined
      lastUrl = undefined
      fault = undefined
      const req = input instanceof Request ? input : undefined
      const initBody = typeof init?.body === "string" ? init.body : undefined
      const body = initBody ?? (req?.body ? await req.clone().text() : undefined)
      lastUrl = clean(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
      emit({
        kind: "request",
        url: lastUrl,
        ...(body !== undefined && {
          body: options?.bodyRedacted && initBody !== undefined ? cleanRedactedBody(body) : clean(body),
        }),
      })
      try {
        const response = await inner(input, init)
        status = response.status
        headersBack = Object.fromEntries(response.headers)
        const id = response.headers.get("request-id") ?? response.headers.get("x-request-id")
        requestId = id === null ? undefined : clean(id)
        if (!response.ok) {
          const error = await response.clone().text()
          fail(new Error(response.statusText), undefined, error)
        }
        return response
      } catch (error) {
        if (init?.signal?.aborted) active = false
        else fail(error)
        throw error
      }
    }
  return { wrap, finish, fail }
}
export type Observer = ReturnType<typeof observe>
