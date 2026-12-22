// The gate in front of every route a listener serves (serve.ts `app`, and the dev session's mount): who may reach the
// tavern over the network, decided from the request's head before its body is read.
//
// Host, on every request. A page that rebinds a name it can answer for to this machine reaches the tavern by that name,
// and a rebound page's same-origin GET carries no other mark (a command's request looks the same), so the name alone
// decides. What matters is who can answer for a name, not whether public DNS hands it out: anyone on the same network
// answers mDNS (`.local`) and LLMNR or NetBIOS (a single label), the network's DNS answers a single label through its
// search domain, and a browser that does not pin `*.localhost` to loopback asks that DNS too. So:
// - an address, `localhost` itself, and a name listed in `TAVERN_HOSTS` (cli/config.ts) pass wherever it listens;
// - a single label or a `.local` name passes only while it listens beyond loopback (`bind`): its port is open to that
//   network then, and whoever answers for the name reaches it directly anyway. Listening on loopback alone, the name
//   would be their only way in;
// - any other name, `*.localhost` among them, only once listed.
//
// Origin, when the request carries `Origin` or `Sec-Fetch-Site` (a browser's): the tavern's own origin (or a listed
// name, which a proxy in front may serve under another scheme or port), or the person's own navigation (`none`).
// Another site's page is refused, a `no-cors` text/plain POST too: it carries its origin. A caller with neither header
// (a command, an SDK, a script) passes. Two requests are let through from anywhere, the name still checked: a top-level
// navigation to the page itself (a link from another site opens the tavern), and a card's bundle file under /__media/
// (immutable, named by its hash, already served to any origin: a card view's opaque sandbox loads its pictures and
// fonts from there). A cross-site GET can still arrive with neither header (a plain-http page, an older browser), so no
// GET on the API changes anything (docs/standards/server.md).
//
// A refused name is told how to list it (`host-refused`) only where it can be the person's own: the Host itself, or a
// page the browser calls same-origin whose name a proxy rewrote on the way. Another site's page is refused plainly.
import { words, type Lang } from "./term/explain.ts"

export interface Gate {
  /** The address the listener binds (`--bind`, TAVERN_BIND): loopback alone, or beyond it. */
  readonly bind: string
  /** Names the person running it listed, from `TAVERN_HOSTS`. */
  readonly hosts: readonly string[]
  /** The language a refusal is worded in. */
  readonly lang: Lang
}

/** A gate with static bind classification and allowed host set precomputed once at listener setup. */
export interface PreparedGate {
  readonly gate: Gate
  readonly isLoopbackBind: boolean
  readonly hosts: ReadonlySet<string>
}

/** What the request is for: the API, the page and its files, or a card's bundle file. */
export type Reach = "api" | "page" | "media"

const HOST = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/
const CANONICAL_IPV4 = /^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/
const SIMPLE_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.?$/

const stripTrailingDot = (s: string) => (s.endsWith(".") ? s.slice(0, -1) : s)

/** Parse a non-zero-padded decimal port in 1..65535; returns -1 for invalid or leading-zero ports. */
const parseSimplePort = (portStr: string): number => {
  const n = portStr.length
  if (n === 0 || n > 5) return -1
  const first = portStr.charCodeAt(0)
  if (first < 49 || first > 57) return -1
  let port = first - 48
  for (let i = 1; i < n; i++) {
    const c = portStr.charCodeAt(i)
    if (c < 48 || c > 57) return -1
    port = port * 10 + (c - 48)
  }
  return port <= 65535 ? port : -1
}

/** Fast-path host parsing for canonical IPv4, `[::1]`, and standard ASCII DNS names with a given default port.
 *  Returns `null` when a non-standard spelling should fall back to `new URL(...)`, or `undefined` when definitely invalid. */
const fastHostFor = (raw: string, defaultPort: number): { host: string; hostname: string } | null | undefined => {
  const len = raw.length
  if (len === 0) return undefined
  if (raw.charCodeAt(0) === 91 /* [ */) {
    if (raw === "[::1]") return { host: "[::1]", hostname: "[::1]" }
    if (raw.startsWith("[::1]:")) {
      const port = parseSimplePort(raw.slice(6))
      if (port === -1) return null
      return port === defaultPort ? { host: "[::1]", hostname: "[::1]" } : { host: raw, hostname: "[::1]" }
    }
    return null
  }
  const colon = raw.indexOf(":")
  const namePart = colon === -1 ? raw : raw.slice(0, colon)
  let port = -1
  if (colon !== -1) {
    const portStr = raw.slice(colon + 1)
    port = parseSimplePort(portStr)
    if (port === -1) return null
  }
  if (CANONICAL_IPV4.test(namePart)) {
    const p1 = namePart.indexOf(".")
    const p2 = namePart.indexOf(".", p1 + 1)
    const p3 = namePart.indexOf(".", p2 + 1)
    if (
      Number(namePart.slice(0, p1)) <= 255 &&
      Number(namePart.slice(p1 + 1, p2)) <= 255 &&
      Number(namePart.slice(p2 + 1, p3)) <= 255 &&
      Number(namePart.slice(p3 + 1)) <= 255
    ) {
      const host = port === -1 || port === defaultPort ? namePart : `${namePart}:${port}`
      return { host, hostname: namePart }
    }
    return undefined
  }
  if (SIMPLE_HOST.test(namePart)) {
    const lower = namePart.toLowerCase()
    const trimmed = stripTrailingDot(lower)
    const lastLabelFirst = trimmed.charCodeAt(trimmed.lastIndexOf(".") + 1)
    // Last label starting with an ASCII letter never triggers WHATWG IPv4 numeric parsing; skip punycode (IDNA).
    if (lastLabelFirst >= 97 && lastLabelFirst <= 122 && !lower.includes("xn--")) {
      const host = port === -1 || port === defaultPort ? lower : `${lower}:${port}`
      return { host, hostname: lower }
    }
  }
  return null
}

/** The request's `host:port` and its name, as a URL reads them (lowercased, an IPv4 in any spelling made
 *  dotted-decimal), or nothing for a header no URL could carry. */
const hostOf = (raw: string): { host: string; hostname: string } | undefined => {
  const fast = fastHostFor(raw, 80)
  if (fast !== null) return fast
  if (!HOST.test(raw)) return undefined
  try {
    const at = new URL(`http://${raw}`)
    return at.hostname ? { host: at.host, hostname: at.hostname } : undefined
  } catch {
    return undefined
  }
}

/** Fast-path parsing for standard `http://...` / `https://...` Origin headers without allocating a `URL`. */
const fastOriginOf = (origin: string): { host: string; hostname: string; origin: string } | undefined => {
  let scheme: "http:" | "https:"
  let defaultPort: number
  let start: number
  if (origin.startsWith("http://")) {
    scheme = "http:"
    defaultPort = 80
    start = 7
  } else if (origin.startsWith("https://")) {
    scheme = "https:"
    defaultPort = 443
    start = 8
  } else {
    return undefined
  }
  const rest = origin.slice(start)
  for (let i = 0; i < rest.length; i++) {
    const c = rest.charCodeAt(i)
    // Any path, query, fragment, userinfo or backslash falls back to URL parsing.
    if (c === 47 || c === 63 || c === 35 || c === 64 || c === 92) return undefined
  }
  const parsed = fastHostFor(rest, defaultPort)
  if (!parsed) return undefined
  return { host: parsed.host, hostname: parsed.hostname, origin: `${scheme}//${parsed.host}` }
}

/** The listener answers this machine alone: bound to `localhost`, 127.0.0.0/8 or ::1 (any spelling a URL reads). */
const loopback = (bind: string) => {
  if (bind === "127.0.0.1" || bind === "localhost" || bind === "::1" || bind === "[::1]") return true
  if (bind === "0.0.0.0" || bind === "::" || bind === "[::]") return false
  const name = URL.parse(`http://${bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind}`)?.hostname
  return (
    name === "localhost" ||
    name === "[::1]" ||
    (name !== undefined && (name.startsWith("127.") || /^\[::ffff:7f[0-9a-f]{2}:/.test(name)))
  )
}

const preparedCache = new WeakMap<Gate, PreparedGate>()

/** Precompute static bind loopback classification and allowed host lookup set for a gate. */
export const prepareGate = (gate: Gate): PreparedGate => {
  let prepared = preparedCache.get(gate)
  if (!prepared) {
    prepared = {
      gate,
      isLoopbackBind: loopback(gate.bind),
      hosts: new Set(gate.hosts),
    }
    preparedCache.set(gate, prepared)
  }
  return prepared
}

const isPrepared = (gate: Gate | PreparedGate): gate is PreparedGate => "isLoopbackBind" in gate

const listed = (hostname: string, prepared: PreparedGate) =>
  prepared.hosts.size > 0 && prepared.hosts.has(stripTrailingDot(hostname))

/** The name a request came by is one this tavern answers to (the rule above). A trailing dot makes a single label a
 *  top-level domain and `localhost.` a name the network's DNS is asked for. */
const answers = (hostname: string, prepared: PreparedGate) => {
  if (hostname.charCodeAt(0) === 91 /* [ */ || IPV4.test(hostname)) return true
  if (hostname === "localhost" || listed(hostname, prepared)) return true
  if (prepared.isLoopbackBind) return false
  return !hostname.includes(".") || stripTrailingDot(hostname).endsWith(".local")
}

const encoder = new TextEncoder()
const refusal = (body: { code: string; message: string; host?: string }) => {
  const bytes = encoder.encode(JSON.stringify(body))
  return new Response(bytes, {
    status: 403,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(bytes.byteLength),
      "x-content-type-options": "nosniff",
    },
  })
}

/** The name refused, worded as the terminal words it (term/words, `host-refused`): which name, and how to allow it. */
const hostRefused = (host: string, gate: Gate) => {
  const w = words[gate.lang]["host-refused"]({ code: "host-refused", message: "", host })
  const message = gate.lang === "zh" ? `${w.what}。${w.why}${w.next}` : `${w.what}. ${w.why} ${w.next}`
  return refusal({ code: "host-refused", message, host })
}

const rejected = (message: string) => refusal({ code: "rejected", message })

/** The 403 a request gets, or nothing when it may go on. */
export const refuse = (request: Request, reach: Reach, gate: Gate | PreparedGate): Response | undefined => {
  const prepared = isPrepared(gate) ? gate : prepareGate(gate)
  const at = hostOf(request.headers.get("host") ?? URL.parse(request.url)?.host ?? "")
  if (!at) return rejected("malformed Host header")
  if (!answers(at.hostname, prepared)) return hostRefused(stripTrailingDot(at.hostname), prepared.gate)

  const origin = request.headers.get("origin")
  const site = request.headers.get("sec-fetch-site")
  if (origin === null && site === null) return undefined
  const read = request.method === "GET" || request.method === "HEAD"
  if (read && reach === "media") return undefined
  if (
    read &&
    reach === "page" &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document"
  )
    return undefined
  if (origin !== null) {
    // Fast path: exact same-origin match against the validated Host header without allocating a URL.
    const sameHttp = origin.startsWith("http://") && origin.length === 7 + at.host.length && origin.endsWith(at.host)
    const sameHttps =
      !sameHttp &&
      origin.startsWith("https://") &&
      !at.host.endsWith(":443") &&
      origin.length === 8 + at.host.length &&
      origin.endsWith(at.host)
    if (!sameHttp && !sameHttps) {
      const fast = fastOriginOf(origin)
      if (fast) {
        if (fast.host !== at.host && !listed(fast.hostname, prepared))
          return site === "same-origin" && fast.hostname.charCodeAt(0) !== 91 /* [ */
            ? hostRefused(stripTrailingDot(fast.hostname), prepared.gate)
            : rejected(`a page at ${fast.origin} may not reach this tavern`)
      } else {
        let from: URL | undefined
        try {
          from = new URL(origin)
        } catch {}
        if (!from || (from.protocol !== "http:" && from.protocol !== "https:") || !from.hostname)
          return rejected(`a request from ${origin.slice(0, 200)} may not reach this tavern`)
        // a page under another name: the tavern's own only when a proxy rewrote Host on the way, which the browser calls
        // same-origin; a cross-site page (or one with no Sec-Fetch-Site to tell) is refused with nothing to list
        if (from.host !== at.host && !listed(from.hostname, prepared))
          return site === "same-origin" && !from.hostname.startsWith("[")
            ? hostRefused(stripTrailingDot(from.hostname), prepared.gate)
            : rejected(`a page at ${from.origin} may not reach this tavern`)
      }
    }
  }
  if (site !== null && site !== "same-origin" && site !== "none")
    return rejected(`a ${site.slice(0, 40)} request may not reach this tavern`)
  return undefined
}
