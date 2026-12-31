import { AsyncLocalStorage } from "node:async_hooks"
import { lookup as dnsLookup } from "node:dns/promises"
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net"
import { Agent, Dispatcher, fetch as routedFetch, ProxyAgent, Socks5ProxyAgent } from "undici/index.js"
import { lookupSystemProxyAsync } from "./system-proxy.ts"

const blockedIpv4 = new BlockList()
blockedIpv4.addSubnet("0.0.0.0", 8, "ipv4") // unspecified
blockedIpv4.addSubnet("10.0.0.0", 8, "ipv4") // private (RFC 1918)
blockedIpv4.addSubnet("100.64.0.0", 10, "ipv4") // carrier-grade NAT (RFC 6598)
blockedIpv4.addSubnet("127.0.0.0", 8, "ipv4") // loopback
blockedIpv4.addSubnet("169.254.0.0", 16, "ipv4") // link-local & cloud metadata
blockedIpv4.addSubnet("172.16.0.0", 12, "ipv4") // private (RFC 1918)
blockedIpv4.addSubnet("192.168.0.0", 16, "ipv4") // private (RFC 1918)
blockedIpv4.addSubnet("224.0.0.0", 4, "ipv4") // multicast
blockedIpv4.addSubnet("240.0.0.0", 4, "ipv4") // reserved / broadcast

const blockedIpv6 = new BlockList()
blockedIpv6.addAddress("::", "ipv6") // unspecified
blockedIpv6.addAddress("::1", "ipv6") // loopback
blockedIpv6.addSubnet("fc00::", 7, "ipv6") // unique local (RFC 4193)
blockedIpv6.addSubnet("fe80::", 10, "ipv6") // link-local
blockedIpv6.addSubnet("ff00::", 8, "ipv6") // multicast
blockedIpv6.addSubnet("::ffff:0:0", 96, "ipv6") // IPv4-mapped IPv6

function normalizeHost(hostname: string): string {
  return hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
}

function isBlockedAddress(ip: string): boolean {
  const clean = ip.replace(/%.*$/, "")
  const family = isIP(clean)
  if (family === 4) return blockedIpv4.check(clean, "ipv4")
  if (family === 6) return blockedIpv6.check(clean, "ipv6")
  return false
}

export function assertPublicTarget(url: URL): void {
  if (url.protocol !== "https:") throw new Error("not an https address")
  if (url.username || url.password) throw new Error("embedded credentials are not allowed")
  const host = normalizeHost(url.hostname)
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("blocked destination host")
  if (isBlockedAddress(host)) throw new Error("blocked destination address")
}

async function lookupPublicAddresses(hostname: string) {
  const host = normalizeHost(hostname)
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("blocked destination host")
  const literalFamily = isIP(host)
  if (literalFamily) {
    if (isBlockedAddress(host)) throw new Error("blocked destination address")
    return [{ address: host, family: literalFamily }]
  }
  const records = await dnsLookup(host, { all: true, verbatim: true })
  if (records.length === 0) throw new Error("no address resolved")
  if (records.some((r) => isBlockedAddress(r.address))) throw new Error("blocked destination address")
  return records
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  void lookupPublicAddresses(hostname).then(
    (records) => {
      const family = typeof options === "object" ? options.family : options
      const filtered = family === 4 || family === 6 ? records.filter((r) => r.family === family) : records
      if (filtered.length === 0) {
        callback(new Error("no matching public address"), "")
        return
      }
      if (typeof options === "object" && options.all) {
        callback(null, filtered)
      } else {
        callback(null, filtered[0].address, filtered[0].family)
      }
    },
    (err: unknown) => {
      callback(err instanceof Error ? err : new Error(String(err)), "")
    },
  )
}

export function bypass(url: URL, exceptions: string) {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    (isIP(host) === 4 && host.startsWith("127."))
  )
    return true
  const port = url.port || (url.protocol === "https:" ? "443" : "80")
  return exceptions
    .toLowerCase()
    .split(/[,\s]+/)
    .some((rule) => {
      if (!rule) return false
      if (rule === "*") return true
      if (rule.includes("/")) {
        const [ip, bits] = rule.split("/")
        const family = isIP(ip)
        if (!family || family !== isIP(host) || !/^\d+$/.test(bits ?? "") || Number(bits) > (family === 4 ? 32 : 128))
          return false
        const list = new BlockList()
        const kind = family === 4 ? "ipv4" : "ipv6"
        list.addSubnet(ip, Number(bits), kind)
        return list.check(host, kind)
      }
      const match = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(rule)
      if (match && match[2] !== port) return false
      const pattern = (match?.[1] ?? rule).replace(/^\[|\]$/g, "").replace(/^\*\./, ".")
      return host.endsWith(pattern.startsWith(".") ? pattern : "." + pattern) || host === pattern
    })
}

export function environmentProxy(url: URL, env: Record<string, string | undefined>) {
  const get = (key: string) => env[key] || env[key.toUpperCase()]
  if (bypass(url, get("no_proxy") ?? "")) return false
  const value = get(url.protocol === "https:" ? "https_proxy" : "http_proxy") || get("all_proxy")
  return value ? (value.includes("://") ? value : "http://" + value) : undefined
}

type SystemCacheEntry = { until: number; value: string; error?: undefined } | { until: number; error: Error }

export function createSystemProxyResolver(
  lookup: (url: URL) => Promise<string>,
  platform: NodeJS.Platform = process.platform,
  ttlMs = 30_000,
  getEnv: () => Record<string, string | undefined> = () => process.env,
) {
  const cache = new Map<string, SystemCacheEntry>()
  const inFlight = new Map<string, Promise<string>>()

  return async (url: URL): Promise<string | false> => {
    const env = environmentProxy(url, getEnv())
    if (env !== undefined) return env
    if (platform !== "win32" && platform !== "darwin" && platform !== "linux") return false
    const key = platform === "darwin" ? url.origin : url.href
    const cached = cache.get(key)
    let address: string
    if (cached && Date.now() < cached.until) {
      if (cached.error) throw cached.error
      address = cached.value
    } else {
      let pending = inFlight.get(key)
      if (!pending) {
        pending = lookup(url)
          .then((value) => {
            if (cache.size >= 128) cache.clear()
            cache.set(key, { until: Date.now() + ttlMs, value })
            return value
          })
          .catch((error: unknown) => {
            const err = error instanceof Error ? error : new Error(String(error))
            if (err.message.startsWith("unsupported system proxy:")) {
              if (cache.size >= 128) cache.clear()
              cache.set(key, { until: Date.now() + ttlMs, error: err })
            }
            throw err
          })
          .finally(() => {
            inFlight.delete(key)
          })
        inFlight.set(key, pending)
      }
      address = await pending
    }
    if (address === "pac") throw new Error("Automatic proxy settings require a manual proxy address in Tavern")
    return address || false
  }
}

const system = createSystemProxyResolver(lookupSystemProxyAsync)

/** A silent connection is probed this often, so a NAT keeps it open while a model thinks and a dead peer is noticed. */
const probing = { keepAliveInitialDelay: 30_000 }
const direct = new Agent({ connect: probing })
const directPublic = new Agent({ connect: { ...probing, lookup: publicLookup } })
// Most installations use one HTTP proxy. Keep its connections warm; switching
// proxies lets in-flight responses on the previous route finish.
let httpProxy: { href: string; agent: ProxyAgent } | undefined
function httpAgent(url: URL) {
  if (httpProxy?.href !== url.href) {
    const agent = new ProxyAgent({ uri: url.href, proxyTunnel: false, proxyTls: probing, requestTls: probing })
    if (httpProxy) void httpProxy.agent.close().catch(() => {})
    httpProxy = { href: url.href, agent }
  }
  return httpProxy.agent
}

type SocksRequestContext = {
  signal?: AbortSignal | null
  sockets: Set<Socket>
  cleanups: Array<() => void>
}
const socksContext = new AsyncLocalStorage<SocksRequestContext>()
const socksProxies = new Map<string, { agent: Socks5ProxyAgent; queued: SocksRequestContext[] }>()
function socksAgent(url: URL) {
  let entry = socksProxies.get(url.href)
  if (!entry) {
    if (socksProxies.size >= 8) {
      const oldest = socksProxies.keys().next().value!
      void socksProxies
        .get(oldest)
        ?.agent.close()
        .catch(() => {})
      socksProxies.delete(oldest)
    }
    const queued: SocksRequestContext[] = []
    const takeQueued = (): SocksRequestContext | undefined => {
      while (queued.length) {
        const next = queued.shift()!
        if (!next.signal?.aborted) return next
      }
      return undefined
    }
    const agent = new Socks5ProxyAgent(url, {
      connect: ({ hostname, port }, callback) => {
        const store = socksContext.getStore()
        if (store) {
          const idx = queued.indexOf(store)
          if (idx >= 0) queued.splice(idx, 1)
        }
        const ctx = store ?? takeQueued()
        // Own the TCP socket even before the SOCKS peer answers its greeting.
        const socket = connect({
          host: hostname.replace(/^\[|\]$/g, ""),
          port: Number(port),
          keepAlive: true,
          ...probing,
        })
        const onAbort = () => socket.destroy()
        const release = () => {
          ctx?.sockets.delete(socket)
          ctx?.signal?.removeEventListener("abort", onAbort)
        }
        if (ctx) {
          if (ctx.signal?.aborted) {
            socket.destroy()
          } else {
            ctx.sockets.add(socket)
            ctx.signal?.addEventListener("abort", onAbort, { once: true })
            ctx.cleanups.push(release)
          }
        }
        const failed = (err: Error) => {
          release()
          callback(err, null)
        }
        socket.once("error", failed)
        socket.once("close", release)
        socket.once("connect", () => {
          socket.off("error", failed)
          callback(null, socket)
        })
      },
    })
    entry = { agent, queued }
    socksProxies.set(url.href, entry)
  }
  return entry
}

// Fetch owns redirects (method, replayable body, credentials). Its dispatcher
// sees each new destination independently, including a cross-origin redirect.
class Routes extends Dispatcher {
  readonly sockets = new Set<Socket>()
  readonly cleanups: Array<() => void> = []
  constructor(
    readonly route: (target: URL) => Promise<string | false>,
    readonly signal?: AbortSignal | null,
    readonly publicOnly = false,
  ) {
    super()
  }
  override dispatch(asked: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
    // undici ends a request whose headers, or whose next bytes, take five minutes. A model may think for longer: the
    // caller's signal ends a request here, nothing else
    const options = { ...asked, headersTimeout: 0, bodyTimeout: 0 }
    const send = async () => {
      const target = new URL(options.path, options.origin)
      if (this.publicOnly) assertPublicTarget(target)
      const proxy = await this.route(target)
      this.signal?.throwIfAborted()
      if (!proxy) {
        if (this.publicOnly) {
          await lookupPublicAddresses(target.hostname)
          this.signal?.throwIfAborted()
          return directPublic.dispatch(options, handler)
        }
        return direct.dispatch(options, handler)
      }
      const url = new URL(proxy.replace(/^socks(?:5h)?:\/\//i, "socks5://"))
      if (url.protocol !== "socks5:") return httpAgent(url).dispatch(options, handler)
      const entry = socksAgent(url)
      const ctx: SocksRequestContext = { signal: this.signal, sockets: this.sockets, cleanups: this.cleanups }
      const unqueue = () => {
        const idx = entry.queued.indexOf(ctx)
        if (idx >= 0) entry.queued.splice(idx, 1)
      }
      entry.queued.push(ctx)
      this.cleanups.push(unqueue)
      return socksContext.run(ctx, () => entry.agent.dispatch(options, handler))
    }
    void send().catch((err) => handler.onError?.(err))
    return false
  }
}

export async function fetchVia(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  route: (url: URL) => Promise<string | false>,
  publicOnly = false,
): Promise<Response> {
  const req = input instanceof Request ? input : undefined
  const dispatcher = new Routes(route, init?.signal ?? req?.signal, publicOnly)
  try {
    const res = await routedFetch(input instanceof Request ? input.url : input, {
      method: init?.method ?? req?.method,
      headers: [...new Headers(init?.headers ?? req?.headers)],
      body: (init?.body ?? req?.body) as import("undici/index.js").RequestInit["body"],
      redirect: init?.redirect ?? req?.redirect,
      signal: dispatcher.signal,
      duplex: "half",
      dispatcher,
    })
    return res as unknown as Response
  } catch (error) {
    for (const socket of dispatcher.sockets) socket.destroy()
    const cause = error instanceof TypeError && error.cause instanceof Error ? error.cause : error
    // A dual-stack connection refusal can have an empty aggregate message.
    throw cause instanceof AggregateError && !cause.message ? (cause.errors[0] ?? cause) : cause
  } finally {
    for (const cleanup of dispatcher.cleanups) cleanup()
  }
}

export const outbound = (input: RequestInfo | URL, init?: RequestInit, option?: string | false) =>
  fetchVia(input, init, option === undefined || option === "system" ? system : async () => option)

export const outboundPublic = (input: RequestInfo | URL, init?: RequestInit, option?: string | false) =>
  fetchVia(input, init, option === undefined || option === "system" ? system : async () => option, true)
