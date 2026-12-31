// Reads over https, for what the install fetches because the player gave it an address: a card library's index and
// files (depot.ts) and a single card's link (library.ts `importLink`). https only, at the address asked and after any
// redirect (a forge's raw links move hosts; none may leave https); a host that does not begin to answer in `ANSWER` is
// given up on, and so is a body still arriving after `WHOLE`; a body over the ceiling asked for is not read (`too-large`,
// 413, for bytes; the caller's code for a card's text). What fails is `Refused` with the caller's code, never a hang.
import type { Fetch } from "@effect-tavern/provider/src/connection.ts"
import { assertPublicTarget, outboundPublic } from "./proxy-host.ts"
import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { Refused } from "./shelf.ts"

/** How long a host has to begin answering, and how long the whole body may take: a heavy card on a slow line needs
 *  the second, a host that says nothing is given up on by the first. */
const ANSWER = 15_000
const WHOLE = 120_000
const MAX_REDIRECTS = 5
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
export const remote = (location: string) => /^https:\/\//i.test(location)

export interface HttpsOptions {
  fetch?: Fetch
  code?: Refused["code"]
  patience?: { answer: number; whole: number }
}

/** One body as bytes, at most `maxBytes` of it. `missing` is what a 404 or 410 throws instead of the caller's code, for
 *  a reader that tells an absent file from an unreadable host. */
export const readHttpsBytes = async (
  address: string | URL,
  {
    fetch: io = outboundPublic,
    code = "depot-unreadable",
    patience = { answer: ANSWER, whole: WHOLE },
    maxBytes,
    missing,
  }: HttpsOptions & { maxBytes: number; missing?: (url: URL) => Error },
): Promise<Uint8Array> => {
  const refuse = (what: string) => new Refused({ code, message: what, status: 502 })
  const tooLarge = (url: URL) =>
    new Refused({ code: "too-large", message: `${url.href}: too large`, status: 413, limit: maxBytes })
  let absent: Error | undefined
  let url: URL
  try {
    url = new URL(address)
  } catch {
    throw refuse(`${String(address)}: not an address`)
  }
  if (url.protocol !== "https:") throw refuse(`${url.href}: not an https address`)
  try {
    assertPublicTarget(url)
  } catch (e) {
    throw refuse(`${url.href}: ${e instanceof Error ? e.message : "blocked destination"}`)
  }
  const gone = new AbortController()
  let timer = setTimeout(() => gone.abort(new Error("no answer")), patience.answer)
  try {
    let current = url
    let res: Response
    for (let hops = 0; ;) {
      res = await io(current, { redirect: "manual", signal: gone.signal })
      if (!REDIRECT_STATUS.has(res.status)) break
      await res.body?.cancel().catch(() => {})
      if (hops >= MAX_REDIRECTS) throw refuse(`${url.href}: too many redirects`)
      const location = res.headers.get("location")
      if (!location) throw refuse(`${current.href}: redirect without location`)
      let next: URL
      try {
        next = new URL(location, current)
      } catch {
        throw refuse(`${current.href}: invalid redirect location`)
      }
      if (next.protocol !== "https:") throw refuse(`${url.href}: redirected off https`)
      try {
        assertPublicTarget(next)
      } catch (e) {
        throw refuse(`${url.href}: ${e instanceof Error ? e.message : "blocked destination"}`)
      }
      current = next
      hops += 1
    }
    clearTimeout(timer)
    timer = setTimeout(() => gone.abort(new Error("the answer took too long")), patience.whole)
    if (res.url) {
      let finalUrl: URL
      try {
        finalUrl = new URL(res.url)
      } catch {
        throw refuse(`${url.href}: redirected off https`)
      }
      if (finalUrl.protocol !== "https:") throw refuse(`${url.href}: redirected off https`)
      try {
        assertPublicTarget(finalUrl)
      } catch (e) {
        throw refuse(`${url.href}: ${e instanceof Error ? e.message : "blocked destination"}`)
      }
    }
    if (missing && (res.status === 404 || res.status === 410)) throw (absent = missing(current))
    if (!res.ok) throw refuse(`${current.href}: HTTP ${res.status}`)
    if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw tooLarge(current)
    if (!res.body) return new Uint8Array(0)
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        throw tooLarge(current)
      }
      chunks.push(value)
    }
    if (chunks.length === 1) return chunks[0]
    const out = new Uint8Array(size)
    for (let i = 0, at = 0; i < chunks.length; at += chunks[i].byteLength, i++) out.set(chunks[i], at)
    return out
  } catch (e) {
    gone.abort()
    if (e instanceof Refused || (absent !== undefined && e === absent)) throw e
    throw refuse(`${url.href}: ${e instanceof Error ? e.message : "no answer"}`)
  } finally {
    clearTimeout(timer)
  }
}

/** One card's text, within the card ceiling; over it is the caller's code, like any other unreadable answer. */
export const readHttps = async (address: string | URL, options: HttpsOptions = {}): Promise<string> => {
  try {
    return new TextDecoder().decode(await readHttpsBytes(address, { ...options, maxBytes: CARD_BYTES }))
  } catch (e) {
    if (e instanceof Refused && e.code === "too-large" && options.code !== "too-large")
      throw new Refused({ code: options.code ?? "depot-unreadable", message: e.message, status: 502 })
    throw e
  }
}
