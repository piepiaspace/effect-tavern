import { AsyncLocalStorage } from "node:async_hooks"
import { BlockList, connect, isIP, type Socket } from "node:net"
import { Agent, Dispatcher, fetch as routedFetch, ProxyAgent, Socks5ProxyAgent } from "undici/index.js"
import { lookupSystemProxyAsync } from "./system-proxy.ts"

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
  ) {
    super()
  }
  override dispatch(asked: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) {
    // undici ends a request whose headers, or whose next bytes, take five minutes. A model may think for longer: the
    // caller's signal ends a request here, nothing else
    const options = { ...asked, headersTimeout: 0, bodyTimeout: 0 }
    const send = async () => {
      const proxy = await this.route(new URL(options.path, options.origin))
      this.signal?.throwIfAborted()
      if (!proxy) return direct.dispatch(options, handler)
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
): Promise<Response> {
  const req = input instanceof Request ? input : undefined
  const dispatcher = new Routes(route, init?.signal ?? req?.signal)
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
