import { CString, dlopen, FFIType, type Pointer, ptr, read } from "bun:ffi"
import { BlockList, isIP } from "node:net"
import { SYSTEM_PROXY_WORKER_SOURCE } from "./system-proxy-worker.ts"

const CF_STRING_ENCODING_UTF8 = 0x08000100
const CF_NUMBER_SINT32_TYPE = 3

const WINHTTP_ACCESS_TYPE_NO_PROXY = 1
const WINHTTP_ACCESS_TYPE_NAMED_PROXY = 3
const WINHTTP_AUTOPROXY_AUTO_DETECT = 0x1
const WINHTTP_AUTOPROXY_CONFIG_URL = 0x2
const WINHTTP_AUTO_DETECT_TYPE_DHCP = 0x1
const WINHTTP_AUTO_DETECT_TYPE_DNS_A = 0x2

const utf8Encoder = new TextEncoder()
const utf16Decoder = new TextDecoder("utf-16le")

function cStringBytes(value: string): Uint8Array {
  const encoded = utf8Encoder.encode(value)
  const buf = new Uint8Array(encoded.byteLength + 1)
  buf.set(encoded)
  return buf
}

function utf16Bytes(value: string): Uint16Array {
  const buf = new Uint16Array(value.length + 1)
  for (let i = 0; i < value.length; i++) buf[i] = value.charCodeAt(i)
  return buf
}

export function normalizeProxyUri(raw: string): { proxy: string; direct: boolean } {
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

// ---------------------------------------------------------------------------
// Windows (kernel32 + winhttp)
// ---------------------------------------------------------------------------

interface WinHTTP {
  GlobalFree: (mem: Ptr) => NullablePtr
  WinHttpGetIEProxyConfigForCurrentUser: (config: Ptr) => number
  WinHttpGetProxyForUrl: (session: Ptr, url: Ptr, options: Ptr, info: Ptr) => number
  session: NullablePtr
}

let winHttp: WinHTTP | null | undefined

function loadWinHTTP(): WinHTTP | null {
  if (winHttp !== undefined) return winHttp
  try {
    const kernel32 = dlopen("kernel32.dll", {
      GetSystemDirectoryW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
      GlobalFree: { args: [FFIType.ptr], returns: FFIType.ptr },
    })
    const sysDirBuf = new Uint16Array(260)
    const len = kernel32.symbols.GetSystemDirectoryW(ptr(sysDirBuf), sysDirBuf.length)
    if (len === 0 || len > sysDirBuf.length) {
      winHttp = null
      return null
    }
    const sysDir = utf16Decoder.decode(new Uint8Array(sysDirBuf.buffer, 0, len * 2))
    const dll = dlopen(`${sysDir}\\winhttp.dll`, {
      WinHttpGetIEProxyConfigForCurrentUser: { args: [FFIType.ptr], returns: FFIType.i32 },
      WinHttpOpen: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u32],
        returns: FFIType.ptr,
      },
      WinHttpSetTimeouts: {
        args: [FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.i32],
        returns: FFIType.i32,
      },
      WinHttpGetProxyForUrl: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
    })
    const agent = utf16Bytes("effect-tavern")
    const session = dll.symbols.WinHttpOpen(ptr(agent), WINHTTP_ACCESS_TYPE_NO_PROXY, null, null, 0)
    if (session) {
      dll.symbols.WinHttpSetTimeouts(session, 5000, 5000, 5000, 5000)
    }
    winHttp = {
      GlobalFree: kernel32.symbols.GlobalFree,
      WinHttpGetIEProxyConfigForCurrentUser: dll.symbols.WinHttpGetIEProxyConfigForCurrentUser,
      WinHttpGetProxyForUrl: dll.symbols.WinHttpGetProxyForUrl,
      session,
    }
  } catch {
    winHttp = null
  }
  return winHttp ?? null
}

function takeWinUTF16(w: WinHTTP, address: number | bigint): string {
  if (!address) return ""
  const p = Number(address) as Pointer
  try {
    const units: Array<number> = []
    for (let i = 0; ; i++) {
      const code = read.u16(p, i * 2)
      if (code === 0) break
      units.push(code)
    }
    if (units.length === 0) return ""
    return utf16Decoder.decode(new Uint8Array(new Uint16Array(units).buffer))
  } finally {
    w.GlobalFree(p)
  }
}

function lookupWindows(target: URL): string {
  const w = loadWinHTTP()
  if (!w) return ""
  // WINHTTP_CURRENT_USER_IE_PROXY_CONFIG (x64/arm64):
  // 0: BOOL fAutoDetect (i32 + 4 pad), 8: lpszAutoConfigUrl, 16: lpszProxy, 24: lpszProxyBypass
  const cfg = new ArrayBuffer(32)
  const cfgView = new DataView(cfg)
  if (!w.WinHttpGetIEProxyConfigForCurrentUser(ptr(new Uint8Array(cfg)))) return ""
  const autoDetect = cfgView.getInt32(0, true) !== 0
  const pac = takeWinUTF16(w, cfgView.getBigUint64(8, true))
  const proxy = takeWinUTF16(w, cfgView.getBigUint64(16, true))
  const bypass = takeWinUTF16(w, cfgView.getBigUint64(24, true))

  if ((autoDetect || pac) && w.session) {
    // WINHTTP_AUTOPROXY_OPTIONS (x64/arm64):
    // 0: dwFlags (u32), 4: dwAutoDetectFlags (u32), 8: lpszAutoConfigUrl (ptr),
    // 16: lpvReserved (ptr), 24: dwReserved (u32), 28: fAutoLogonIfChallenged (i32)
    const opts = new ArrayBuffer(32)
    const optsView = new DataView(opts)
    let flags = 0
    if (autoDetect) {
      flags |= WINHTTP_AUTOPROXY_AUTO_DETECT
      optsView.setUint32(4, WINHTTP_AUTO_DETECT_TYPE_DHCP | WINHTTP_AUTO_DETECT_TYPE_DNS_A, true)
    }
    const pacBuf = pac ? utf16Bytes(pac) : null
    if (pacBuf) {
      flags |= WINHTTP_AUTOPROXY_CONFIG_URL
      optsView.setBigUint64(8, BigInt(ptr(pacBuf)), true)
    }
    optsView.setUint32(0, flags, true)
    optsView.setInt32(28, 1, true)

    const targetBuf = utf16Bytes(target.href)
    // WINHTTP_PROXY_INFO (x64/arm64):
    // 0: dwAccessType (u32 + 4 pad), 8: lpszProxy, 16: lpszProxyBypass
    const info = new ArrayBuffer(24)
    const infoView = new DataView(info)
    const optsBytes = new Uint8Array(opts)
    const infoBytes = new Uint8Array(info)
    // Pin FFI buffers across the blocking WinHTTP call so JSC GC cannot reclaim `pacBuf` while `opts` holds its raw ptr.
    _winHttpPin = [pacBuf, targetBuf, optsBytes, infoBytes]
    let ok = false
    try {
      ok = Boolean(w.WinHttpGetProxyForUrl(w.session, ptr(targetBuf), ptr(optsBytes), ptr(infoBytes)))
    } finally {
      _winHttpPin = null
    }
    if (ok) {
      const accessType = infoView.getUint32(0, true)
      const autoProxy = takeWinUTF16(w, infoView.getBigUint64(8, true))
      const autoBypass = takeWinUTF16(w, infoView.getBigUint64(16, true))
      if (accessType !== WINHTTP_ACCESS_TYPE_NAMED_PROXY) return ""
      return parseWindowsStaticProxy(autoProxy, autoBypass, target)
    }
  }

  return parseWindowsStaticProxy(proxy, bypass, target)
}

let _winHttpPin: unknown = null

// ---------------------------------------------------------------------------
// Linux (libgio-2.0.so.0)
// ---------------------------------------------------------------------------

interface LinuxGIO {
  g_proxy_resolver_get_default: () => NullablePtr
  g_proxy_resolver_lookup: (resolver: Ptr, uri: Ptr, cancellable: NullablePtr, errorOut: Ptr) => NullablePtr
  g_strfreev: (strv: Ptr) => void
  g_error_free: (err: Ptr) => void
}

let linuxGIO: LinuxGIO | null | undefined

function loadLinuxGIO(): LinuxGIO | null {
  if (linuxGIO !== undefined) return linuxGIO
  try {
    const lib = dlopen("libgio-2.0.so.0", {
      g_proxy_resolver_get_default: { args: [], returns: FFIType.ptr },
      g_proxy_resolver_lookup: {
        args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.ptr,
      },
      g_strfreev: { args: [FFIType.ptr], returns: FFIType.void },
      g_error_free: { args: [FFIType.ptr], returns: FFIType.void },
    })
    linuxGIO = lib.symbols
  } catch {
    linuxGIO = null
  }
  return linuxGIO ?? null
}

function lookupLinux(target: URL): string {
  const gio = loadLinuxGIO()
  if (!gio) return ""
  const resolver = gio.g_proxy_resolver_get_default()
  if (!resolver) return ""
  const uriBytes = cStringBytes(target.href)
  const errBuf = new BigUint64Array(1)
  const list = gio.g_proxy_resolver_lookup(resolver, ptr(uriBytes), null, ptr(errBuf))
  if (!list) {
    const errAddr = errBuf[0]
    if (errAddr) gio.g_error_free(Number(errAddr) as Pointer)
    return ""
  }
  const listPtr = Number(list) as Pointer
  try {
    const uris: Array<string> = []
    for (let i = 0; ; i++) {
      const entry = read.ptr(listPtr, i * 8)
      if (!entry) break
      uris.push(new CString(entry).toString())
    }
    return firstSupportedProxy(uris)
  } finally {
    gio.g_strfreev(list)
  }
}

export function lookupSystemProxy(target: URL | string): string {
  const url = typeof target === "string" ? new URL(target) : target
  if (process.platform === "darwin") return lookupDarwin(url)
  if (process.platform === "win32") return lookupWindows(url)
  if (process.platform === "linux") return lookupLinux(url)
  return ""
}

const LOOKUP_TIMEOUT_MS = 5_000

type WorkerLookupResult =
  | { kind: "direct" }
  | { kind: "darwin" }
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
  if (result.kind === "darwin") return lookupDarwin(target)
  return ""
}

export async function lookupSystemProxyInWorker(target: URL | string, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<string> {
  const url = typeof target === "string" ? new URL(target) : target
  const result = await defaultWorkerRunner(url, timeoutMs)
  return resolveWorkerResult(result, url)
}

export async function lookupSystemProxyAsync(target: URL | string, timeoutMs = LOOKUP_TIMEOUT_MS): Promise<string> {
  const url = typeof target === "string" ? new URL(target) : target
  if (process.platform === "darwin") return lookupDarwin(url)
  if (process.platform === "win32" || process.platform === "linux") {
    return lookupSystemProxyInWorker(url, timeoutMs)
  }
  return ""
}
