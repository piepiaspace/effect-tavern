// What this server hands a client to bring back, sealed: the state a question rides out on (server.ts) and a legacy
// HTTP client's session (http.ts). The client holds it, so it can only be this process's own and unaltered: an HMAC
// under a key made at start, an expiry inside. A restart makes every sealed value stale; the client asks again or
// opens a new session, as the spec has it do.
import { hmac } from "@noble/hashes/hmac.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"

const KEY = crypto.getRandomValues(new Uint8Array(32))

const b64 = (s: string) =>
  btoa(String.fromCharCode(...utf8ToBytes(s)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
const unb64 = (s: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)))
const sign = (body: string) => bytesToHex(hmac(sha256, KEY, utf8ToBytes(body)))

/** `value`, sealed for `ttlMs`. */
export const seal = (value: object, ttlMs: number): string => {
  const body = b64(JSON.stringify({ v: value, e: Date.now() + ttlMs }))
  return `${body}.${sign(body)}`
}

/** What `seal` sealed, while fresh and untouched; otherwise nothing. */
export const unseal = (sealed: string): Record<string, unknown> | undefined => {
  const [body, mac, extra] = sealed.split(".")
  if (!body || !mac || extra !== undefined || sign(body) !== mac) return undefined
  try {
    const s = JSON.parse(unb64(body)) as { v?: unknown; e?: unknown }
    if (typeof s.e !== "number" || s.e < Date.now() || typeof s.v !== "object" || s.v === null) return undefined
    return s.v as Record<string, unknown>
  } catch {
    return undefined
  }
}

/** A digest of a value's canonical JSON. */
export const digest = (value: string): string => bytesToHex(sha256(utf8ToBytes(value)))
