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

/** What the request is for: the API, the page and its files, or a card's bundle file. */
export type Reach = "api" | "page" | "media"

const HOST = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(?::\d{1,5})?$/
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** The request's `host:port` and its name, as a URL reads them (lowercased, an IPv4 in any spelling made
 *  dotted-decimal), or nothing for a header no URL could carry. */
const hostOf = (raw: string) => {
  if (!HOST.test(raw)) return undefined
  try {
    const at = new URL(`http://${raw}`)
    return at.hostname ? { host: at.host, hostname: at.hostname } : undefined
  } catch {
    return undefined
  }
}

const listed = (hostname: string, gate: Gate) => gate.hosts.includes(hostname.replace(/\.$/, ""))

/** The listener answers this machine alone: bound to `localhost`, 127.0.0.0/8 or ::1 (any spelling a URL reads). */
const loopback = (bind: string) => {
  const name = URL.parse(`http://${bind.includes(":") && !bind.startsWith("[") ? `[${bind}]` : bind}`)?.hostname
  return (
    name === "localhost" ||
    name === "[::1]" ||
    (name !== undefined && (name.startsWith("127.") || /^\[::ffff:7f[0-9a-f]{2}:/.test(name)))
  )
}

/** The name a request came by is one this tavern answers to (the rule above). A trailing dot makes a single label a
 *  top-level domain and `localhost.` a name the network's DNS is asked for. */
const answers = (hostname: string, gate: Gate) => {
  if (hostname.startsWith("[") || IPV4.test(hostname)) return true
  if (hostname === "localhost" || listed(hostname, gate)) return true
  if (loopback(gate.bind)) return false
  return !hostname.includes(".") || hostname.replace(/\.$/, "").endsWith(".local")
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
export const refuse = (request: Request, reach: Reach, gate: Gate): Response | undefined => {
  const at = hostOf(request.headers.get("host") ?? URL.parse(request.url)?.host ?? "")
  if (!at) return rejected("malformed Host header")
  if (!answers(at.hostname, gate)) return hostRefused(at.hostname.replace(/\.$/, ""), gate)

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
    let from: URL | undefined
    try {
      from = new URL(origin)
    } catch {}
    if (!from || (from.protocol !== "http:" && from.protocol !== "https:") || !from.hostname)
      return rejected(`a request from ${origin.slice(0, 200)} may not reach this tavern`)
    // a page under another name: the tavern's own only when a proxy rewrote Host on the way, which the browser calls
    // same-origin; a cross-site page (or one with no Sec-Fetch-Site to tell) is refused with nothing to list
    if (from.host !== at.host && !listed(from.hostname, gate))
      return site === "same-origin" && !from.hostname.startsWith("[")
        ? hostRefused(from.hostname.replace(/\.$/, ""), gate)
        : rejected(`a page at ${from.origin} may not reach this tavern`)
  }
  if (site !== null && site !== "same-origin" && site !== "none")
    return rejected(`a ${site.slice(0, 40)} request may not reach this tavern`)
  return undefined
}
