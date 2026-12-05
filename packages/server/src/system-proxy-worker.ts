// Self-contained ES module source for the lazy Bun Worker that runs blocking
// Windows (WinHTTP WPAD/PAC) and Linux (GIO) FFI proxy lookups off the main
// event loop. Embedded as source so `bun build --compile` bundles it cleanly
// without needing a separate worker entrypoint on disk.
export const SYSTEM_PROXY_WORKER_SOURCE = /* js */ `
import { CString, dlopen, FFIType, ptr, read } from "bun:ffi"

const WINHTTP_ACCESS_TYPE_NO_PROXY = 1
const WINHTTP_ACCESS_TYPE_NAMED_PROXY = 3
const WINHTTP_AUTOPROXY_AUTO_DETECT = 0x1
const WINHTTP_AUTOPROXY_CONFIG_URL = 0x2
const WINHTTP_AUTO_DETECT_TYPE_DHCP = 0x1
const WINHTTP_AUTO_DETECT_TYPE_DNS_A = 0x2

const utf8Encoder = new TextEncoder()
const utf16Decoder = new TextDecoder("utf-16le")

function cStringBytes(value) {
  const encoded = utf8Encoder.encode(value)
  const buf = new Uint8Array(encoded.byteLength + 1)
  buf.set(encoded)
  return buf
}

function utf16Bytes(value) {
  const buf = new Uint16Array(value.length + 1)
  for (let i = 0; i < value.length; i++) buf[i] = value.charCodeAt(i)
  return buf
}

let winHttp

function loadWinHTTP() {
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
    const dll = dlopen(sysDir + "\\\\winhttp.dll", {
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

function takeWinUTF16(w, address) {
  if (!address) return ""
  const p = Number(address)
  try {
    const units = []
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

function lookupWindowsRaw(href) {
  const w = loadWinHTTP()
  if (!w) return { kind: "direct" }
  const cfg = new ArrayBuffer(32)
  const cfgView = new DataView(cfg)
  if (!w.WinHttpGetIEProxyConfigForCurrentUser(ptr(new Uint8Array(cfg)))) return { kind: "direct" }
  const autoDetect = cfgView.getInt32(0, true) !== 0
  const pac = takeWinUTF16(w, cfgView.getBigUint64(8, true))
  const proxy = takeWinUTF16(w, cfgView.getBigUint64(16, true))
  const bypass = takeWinUTF16(w, cfgView.getBigUint64(24, true))

  if ((autoDetect || pac) && w.session) {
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

    const targetBuf = utf16Bytes(href)
    const info = new ArrayBuffer(24)
    const infoView = new DataView(info)
    const optsBytes = new Uint8Array(opts)
    const infoBytes = new Uint8Array(info)
    // Pin FFI buffers across the blocking WinHTTP call so JSC GC cannot reclaim pacBuf while opts holds its raw ptr.
    winHttpPin = [pacBuf, targetBuf, optsBytes, infoBytes]
    let ok = false
    try {
      ok = Boolean(w.WinHttpGetProxyForUrl(w.session, ptr(targetBuf), ptr(optsBytes), ptr(infoBytes)))
    } finally {
      winHttpPin = null
    }
    if (ok) {
      const accessType = infoView.getUint32(0, true)
      const autoProxy = takeWinUTF16(w, infoView.getBigUint64(8, true))
      const autoBypass = takeWinUTF16(w, infoView.getBigUint64(16, true))
      if (accessType !== WINHTTP_ACCESS_TYPE_NAMED_PROXY) return { kind: "direct" }
      return { kind: "windows", proxy: autoProxy, bypass: autoBypass }
    }
  }

  return { kind: "windows", proxy, bypass }
}

let winHttpPin = null

let linuxGIO

function loadLinuxGIO() {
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

function lookupLinuxRaw(href) {
  const gio = loadLinuxGIO()
  if (!gio) return { kind: "direct" }
  const resolver = gio.g_proxy_resolver_get_default()
  if (!resolver) return { kind: "direct" }
  const uriBytes = cStringBytes(href)
  const errBuf = new BigUint64Array(1)
  const list = gio.g_proxy_resolver_lookup(resolver, ptr(uriBytes), null, ptr(errBuf))
  if (!list) {
    const errAddr = errBuf[0]
    if (errAddr) gio.g_error_free(Number(errAddr))
    return { kind: "direct" }
  }
  const listPtr = Number(list)
  try {
    const uris = []
    for (let i = 0; ; i++) {
      const entry = read.ptr(listPtr, i * 8)
      if (!entry) break
      uris.push(new CString(entry).toString())
    }
    return { kind: "linux", uris }
  } finally {
    gio.g_strfreev(list)
  }
}

self.onmessage = (event) => {
  const { id, url } = event.data
  try {
    let result = { kind: "direct" }
    if (process.platform === "win32") result = lookupWindowsRaw(url)
    else if (process.platform === "linux") result = lookupLinuxRaw(url)
    else if (process.platform === "darwin") result = { kind: "darwin" }
    self.postMessage({ id, ok: true, result })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    self.postMessage({ id, ok: false, error: message })
  }
}
`
