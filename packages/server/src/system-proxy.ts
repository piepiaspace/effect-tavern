import { dlopen, FFIType, type Pointer, ptr } from "bun:ffi"
import { BlockList, isIP } from "node:net"
import { SYSTEM_PROXY_WORKER_SOURCE } from "./system-proxy-worker.ts"

const CF_STRING_ENCODING_UTF8 = 0x08000100
const CF_NUMBER_SINT32_TYPE = 3

const utf8Encoder = new TextEncoder()

function cStringBytes(value: string): Uint8Array {
  const encoded = utf8Encoder.encode(value)
  const buf = new Uint8Array(encoded.byteLength + 1)
  buf.set(encoded)
  return buf
}

function normalizeProxyUri(raw: string): { proxy: string; direct: boolean } {
  const s = raw.trim()
  if (!s) return { proxy: "", direct: false }
  const lower = s.toLowerCase()
  if (lower === "direct://" || lower === "direct") return { proxy: "", direct: true }
  let parsed: URL
  try {
    parsed = new URL(s)
  } catch {
    return { proxy: "", direct: false }
  }
  if (!parsed.hostname) return { proxy: "", direct: false }
  let scheme = parsed.protocol.slice(0, -1).toLowerCase()
  if (scheme === "socks") scheme = "socks5"
  if (scheme !== "http" && scheme !== "https" && scheme !== "socks5" && scheme !== "socks5h") {
    return { proxy: "", direct: false }
  }
  const auth = parsed.username ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@` : ""
  return { proxy: `${scheme}://${auth}${parsed.host}`, direct: false }
}

export function firstSupportedProxy(list: ReadonlyArray<string>): string {
  let firstUnsupported = ""
  for (const raw of list) {
    const item = raw.trim()
    if (!item) continue
    const { proxy, direct } = normalizeProxyUri(item)
    if (direct) return ""
    if (proxy) return proxy
    if (!firstUnsupported) firstUnsupported = item
  }
  if (firstUnsupported) {
    throw new Error(`unsupported system proxy: ${firstUnsupported}`)
  }
  return ""
}

function splitWindowsList(value: string): Array<string> {
  return value.split(/[;\s]+/).filter(Boolean)
}

function matchGlob(pattern: string, value: string): boolean {
  const star = pattern.indexOf("*")
  if (star === -1) return pattern === value
  const before = pattern.slice(0, star)
  if (!value.startsWith(before)) return false
  const after = pattern.slice(star + 1)
  const rest = value.slice(before.length)
  for (let i = 0; i <= rest.length; i++) {
    if (matchGlob(after, rest.slice(i))) return true
  }
  return false
}

export function isWindowsBypassed(list: string, target: URL): boolean {
  const host = target.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
  if (!host) return false
  const targetScheme = target.protocol.replace(/:$/, "").toLowerCase()
  const targetPort = target.port || (targetScheme === "https" ? "443" : targetScheme === "http" ? "80" : "")
  const hostFamily = isIP(host)
  for (const rawEntry of splitWindowsList(list.toLowerCase())) {
    const schemeSep = rawEntry.indexOf("://")
    let entry = rawEntry
    if (schemeSep >= 0) {
      const entryScheme = rawEntry.slice(0, schemeSep)
      if (entryScheme !== targetScheme) continue
      entry = rawEntry.slice(schemeSep + 3)
    }
    if (entry === "<local>") {
      if (hostFamily === 0 && !host.includes(".")) return true
      continue
    }
    if (entry.startsWith("<")) continue
    if (entry.includes("/")) {
      const [ip, bits] = entry.split("/")
      const family = isIP(ip ?? "")
      if (
        family !== 0 &&
        family === hostFamily &&
        /^\d+$/.test(bits ?? "") &&
        Number(bits) <= (family === 4 ? 32 : 128)
      ) {
        const block = new BlockList()
        const kind = family === 4 ? "ipv4" : "ipv6"
        block.addSubnet(ip, Number(bits), kind)
        if (block.check(host, kind)) return true
      }
      continue
    }
    const portMatch = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(entry)
    if (portMatch) {
      if (portMatch[2] !== targetPort) continue
      entry = portMatch[1]!
    }
    entry = entry.replace(/^\[|\]$/g, "")
    if (entry.startsWith(".")) entry = "*" + entry
    if (matchGlob(entry, host)) return true
  }
  return false
}

function parseWindowsEntry(raw: string, defaultScheme: string): string {
  const s = raw.trim()
  if (!s) return ""
  return normalizeProxyUri(s.includes("://") ? s : `${defaultScheme}://${s}`).proxy
}

export function parseWindowsProxyList(list: string, scheme: string): string {
  let all = ""
  let socks = ""
  const targetScheme = scheme.toLowerCase()
  for (const entry of splitWindowsList(list)) {
    const eq = entry.indexOf("=")
    if (eq === -1) {
      if (!all) all = parseWindowsEntry(entry, "http")
      continue
    }
    const key = entry.slice(0, eq).trim().toLowerCase()
    const val = entry.slice(eq + 1)
    if (key === targetScheme) {
      const parsed = parseWindowsEntry(val, "http")
      if (parsed) return parsed
    } else if (key === "socks" && !socks) {
      socks = parseWindowsEntry(val, "socks5")
    }
  }
  return all || socks
}

export function parseWindowsStaticProxy(proxy: string, bypass: string, target: URL): string {
  if (!proxy || isWindowsBypassed(bypass, target)) return ""
  return parseWindowsProxyList(proxy, target.protocol.replace(/:$/, ""))
}

// ---------------------------------------------------------------------------
// macOS (CoreFoundation + CFNetwork)
// ---------------------------------------------------------------------------

type Ptr = Pointer | bigint
type NullablePtr = Ptr | null

interface DarwinCF {
  CFRelease: (cf: Ptr) => void
  CFGetTypeID: (cf: Ptr) => bigint | number
  CFEqual: (a: Ptr, b: Ptr) => boolean
  CFStringGetTypeID: () => bigint | number
  CFNumberGetTypeID: () => bigint | number
  CFDictionaryGetTypeID: () => bigint | number
  CFStringCreateWithCString: (alloc: NullablePtr, str: Ptr, encoding: number) => NullablePtr
  CFStringGetLength: (s: Ptr) => bigint | number
  CFStringGetMaximumSizeForEncoding: (len: bigint | number, encoding: number) => bigint | number
  CFStringGetCString: (s: Ptr, buf: Ptr, size: bigint | number, encoding: number) => boolean
  CFNumberGetValue: (n: Ptr, type: number, out: Ptr) => boolean
  CFURLCreateWithString: (alloc: NullablePtr, str: Ptr, base: NullablePtr) => NullablePtr
  CFArrayGetCount: (arr: Ptr) => bigint | number
  CFArrayGetValueAtIndex: (arr: Ptr, idx: number) => NullablePtr
  CFDictionaryGetValue: (dict: Ptr, key: Ptr) => NullablePtr
  CFNetworkCopySystemProxySettings: () => NullablePtr
  CFNetworkCopyProxiesForURL: (url: Ptr, settings: Ptr) => NullablePtr
  keys: {
    type: Ptr
    host: Ptr
    port: Ptr
    user: Ptr
    pass: Ptr
    typeNone: Ptr
    typeHTTP: Ptr
    typeHTTPS: Ptr
    typeSOCKS: Ptr
    typePACURL: Ptr
    typePACScript: Ptr
  }
}

let darwinCF: DarwinCF | null | undefined

function loadDarwinCF(): DarwinCF | null {
  if (darwinCF !== undefined) return darwinCF
  try {
    const core = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
      CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
      CFGetTypeID: { args: [FFIType.ptr], returns: FFIType.u64 },
      CFEqual: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      CFStringGetTypeID: { args: [], returns: FFIType.u64 },
      CFNumberGetTypeID: { args: [], returns: FFIType.u64 },
      CFDictionaryGetTypeID: { args: [], returns: FFIType.u64 },
      CFStringCreateWithCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
      CFStringGetLength: { args: [FFIType.ptr], returns: FFIType.i64 },
      CFStringGetMaximumSizeForEncoding: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i64 },
      CFStringGetCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.i64, FFIType.u32], returns: FFIType.bool },
      CFNumberGetValue: { args: [FFIType.ptr, FFIType.i64, FFIType.ptr], returns: FFIType.bool },
      CFURLCreateWithString: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      CFArrayGetCount: { args: [FFIType.ptr], returns: FFIType.i64 },
      CFArrayGetValueAtIndex: { args: [FFIType.ptr, FFIType.i64], returns: FFIType.ptr },
      CFDictionaryGetValue: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    })
    const network = dlopen("/System/Library/Frameworks/CFNetwork.framework/CFNetwork", {
      CFNetworkCopySystemProxySettings: { args: [], returns: FFIType.ptr },
      CFNetworkCopyProxiesForURL: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
    })
    const cfStr = (value: string): Ptr => {
      const bytes = cStringBytes(value)
      const ref = core.symbols.CFStringCreateWithCString(null, ptr(bytes), CF_STRING_ENCODING_UTF8)
      if (!ref) throw new Error(`CFStringCreateWithCString failed for ${value}`)
      return ref
    }
    darwinCF = {
      ...core.symbols,
      ...network.symbols,
      keys: {
        type: cfStr("kCFProxyTypeKey"),
        host: cfStr("kCFProxyHostNameKey"),
        port: cfStr("kCFProxyPortNumberKey"),
        user: cfStr("kCFProxyUsernameKey"),
        pass: cfStr("kCFProxyPasswordKey"),
        typeNone: cfStr("kCFProxyTypeNone"),
        typeHTTP: cfStr("kCFProxyTypeHTTP"),
        typeHTTPS: cfStr("kCFProxyTypeHTTPS"),
        typeSOCKS: cfStr("kCFProxyTypeSOCKS"),
        typePACURL: cfStr("kCFProxyTypeAutoConfigurationURL"),
        typePACScript: cfStr("kCFProxyTypeAutoConfigurationJavaScript"),
      },
    }
  } catch {
    darwinCF = null
  }
  return darwinCF ?? null
}

function readCFString(cf: DarwinCF, ref: NullablePtr): string {
  if (!ref || cf.CFGetTypeID(ref) !== cf.CFStringGetTypeID()) return ""
  const len = cf.CFStringGetLength(ref)
  const maxSize = Number(cf.CFStringGetMaximumSizeForEncoding(len, CF_STRING_ENCODING_UTF8)) + 1
  if (maxSize <= 1) return ""
  const buf = new Uint8Array(maxSize)
  if (!cf.CFStringGetCString(ref, ptr(buf), maxSize, CF_STRING_ENCODING_UTF8)) return ""
  const nul = buf.indexOf(0)
  return new TextDecoder().decode(nul >= 0 ? buf.subarray(0, nul) : buf)
}

function readCFInt32(cf: DarwinCF, ref: NullablePtr): number {
  if (!ref || cf.CFGetTypeID(ref) !== cf.CFNumberGetTypeID()) return 0
  const out = new Int32Array(1)
  return cf.CFNumberGetValue(ref, CF_NUMBER_SINT32_TYPE, ptr(out)) ? out[0] : 0
}

function formatDarwinProxy(cf: DarwinCF, scheme: string, dict: Ptr): string {
  const host = readCFString(cf, cf.CFDictionaryGetValue(dict, cf.keys.host))
  if (!host) return ""
  const port = readCFInt32(cf, cf.CFDictionaryGetValue(dict, cf.keys.port))
  const user = readCFString(cf, cf.CFDictionaryGetValue(dict, cf.keys.user))
  const pass = readCFString(cf, cf.CFDictionaryGetValue(dict, cf.keys.pass))
  const auth = user ? `${encodeURIComponent(user)}${pass ? `:${encodeURIComponent(pass)}` : ""}@` : ""
  const bracketedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  return `${scheme}://${auth}${bracketedHost}${port > 0 ? `:${port}` : ""}`
}

function lookupDarwin(target: URL): string {
  const cf = loadDarwinCF()
  if (!cf) return ""
  const hrefBytes = cStringBytes(target.href)
  const cfStr = cf.CFStringCreateWithCString(null, ptr(hrefBytes), CF_STRING_ENCODING_UTF8)
  if (!cfStr) return ""
  let cfUrl: NullablePtr = null
  let settings: NullablePtr = null
  let proxies: NullablePtr = null
  try {
    cfUrl = cf.CFURLCreateWithString(null, cfStr, null)
    if (!cfUrl) return ""
    settings = cf.CFNetworkCopySystemProxySettings()
    if (!settings) return ""
    proxies = cf.CFNetworkCopyProxiesForURL(cfUrl, settings)
    if (!proxies) return ""
    const count = Number(cf.CFArrayGetCount(proxies))
    const dictType = cf.CFDictionaryGetTypeID()
    for (let i = 0; i < count; i++) {
      const entry = cf.CFArrayGetValueAtIndex(proxies, i)
      if (!entry || cf.CFGetTypeID(entry) !== dictType) continue
      const type = cf.CFDictionaryGetValue(entry, cf.keys.type)
      if (!type) continue
      if (cf.CFEqual(type, cf.keys.typeNone)) return ""
      if (cf.CFEqual(type, cf.keys.typeHTTP) || cf.CFEqual(type, cf.keys.typeHTTPS)) {
        const uri = formatDarwinProxy(cf, "http", entry)
        if (uri) return uri
      } else if (cf.CFEqual(type, cf.keys.typeSOCKS)) {
        const uri = formatDarwinProxy(cf, "socks5", entry)
        if (uri) return uri
      } else if (cf.CFEqual(type, cf.keys.typePACURL) || cf.CFEqual(type, cf.keys.typePACScript)) {
        return "pac"
      }
    }
    return ""
  } finally {
    if (proxies) cf.CFRelease(proxies)
    if (settings) cf.CFRelease(settings)
    if (cfUrl) cf.CFRelease(cfUrl)
    cf.CFRelease(cfStr)
  }
}

const LOOKUP_TIMEOUT_MS = 5_000

type WorkerLookupResult =
  | { kind: "direct" }
  | { kind: "windows"; proxy: string; bypass: string }
  | { kind: "linux"; uris: Array<string> }

interface WorkerResponse {
  id: number
  ok: boolean
  result?: WorkerLookupResult
  error?: string
}

interface PendingLookup {
  resolve: (result: WorkerLookupResult) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export function createWorkerLookupRunner(createWorker: () => Worker) {
  let proxyWorker: Worker | null = null
  let nextLookupId = 1
  const pendingLookups = new Map<number, PendingLookup>()

  function resetProxyWorker(reason: Error) {
    const active = proxyWorker
    proxyWorker = null
    if (active) {
      active.onmessage = null
      active.onerror = null
      active.terminate()
    }
    for (const [, pending] of pendingLookups) {
      clearTimeout(pending.timer)
      pending.reject(reason)
    }
    pendingLookups.clear()
  }

  function ensureProxyWorker(): Worker {
    if (proxyWorker) return proxyWorker
    const worker = createWorker()
    ;(worker as Worker & { unref?: () => void }).unref?.()
    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const { id, ok, result, error } = event.data
      const pending = pendingLookups.get(id)
      if (!pending) return
      pendingLookups.delete(id)
      clearTimeout(pending.timer)
      if (ok) pending.resolve(result ?? { kind: "direct" })
      else pending.reject(new Error(error ?? "system proxy lookup failed"))
    }
    worker.onerror = (event) => {
      const message = event instanceof ErrorEvent && event.message ? event.message : "system proxy worker error"
      resetProxyWorker(new Error(message))
    }
    proxyWorker = worker
    return worker
  }

  return function run(target: URL, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<WorkerLookupResult> {
    const worker = ensureProxyWorker()
    const id = nextLookupId++
    return new Promise<WorkerLookupResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        resetProxyWorker(new Error("system proxy lookup timed out"))
      }, timeoutMs)
      pendingLookups.set(id, { resolve, reject, timer })
      worker.postMessage({ id, url: target.href })
    })
  }
}

let workerBlobUrl: string | null = null
const defaultWorkerRunner = createWorkerLookupRunner(() => {
  if (!workerBlobUrl) {
    workerBlobUrl = URL.createObjectURL(new Blob([SYSTEM_PROXY_WORKER_SOURCE], { type: "application/javascript" }))
  }
  return new Worker(workerBlobUrl)
})

function resolveWorkerResult(result: WorkerLookupResult, target: URL): string {
  if (result.kind === "windows") return parseWindowsStaticProxy(result.proxy, result.bypass, target)
  if (result.kind === "linux") return firstSupportedProxy(result.uris)
  return ""
}

export async function lookupSystemProxyAsync(target: URL | string, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<string> {
  const url = typeof target === "string" ? new URL(target) : target
  if (process.platform === "darwin") return lookupDarwin(url)
  if (process.platform === "win32" || process.platform === "linux") {
    return resolveWorkerResult(await defaultWorkerRunner(url, timeoutMs), url)
  }
  return ""
}
