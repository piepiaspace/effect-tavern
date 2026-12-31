// The page's fetch (host.ts) passes this option to Go.
export const bypass = (url: URL, _exceptions: string): boolean => {
  const host = url.hostname.replace(/^\[|\]$/g, "")
  return host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127(\.\d+){3}$/.test(host)
}

function isBlockedIpv4(host: string): boolean {
  const parts = host.split(".")
  if (parts.length !== 4 || !parts.every((p) => /^\d+$/.test(p))) return false
  const octets = parts.map(Number)
  if (octets.some((n) => n < 0 || n > 255)) return false
  const [a, b] = octets
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10
    a === 127 || // 127.0.0.0/8
    (a === 169 && b === 254) || // 169.254.0.0/16
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  )
}

function isBlockedIpv6(host: string): boolean {
  const clean = host.replace(/%.*$/, "")
  if (!clean.includes(":")) return false
  const halves = clean.split("::")
  if (halves.length > 2) return false
  const parsePart = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : [])
  const left = parsePart(halves[0])
  const right = halves.length === 2 ? parsePart(halves[1]) : []
  const missing = 8 - (left.length + right.length)
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return false
  const groups = [...left, ...Array<number>(missing).fill(0), ...right]
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g) || g < 0 || g > 0xffff)) return false
  const allZeroPrefix = groups.slice(0, 7).every((g) => g === 0)
  if (allZeroPrefix && (groups[7] === 0 || groups[7] === 1)) return true // :: and ::1
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return true // ::ffff:0:0/96
  if ((groups[0] & 0xfe00) === 0xfc00) return true // fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true // fe80::/10
  if ((groups[0] & 0xff00) === 0xff00) return true // ff00::/8
  return false
}

export const assertPublicTarget = (url: URL): void => {
  if (url.protocol !== "https:") throw new Error("not an https address")
  if (url.username || url.password) throw new Error("embedded credentials are not allowed")
  const host = url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("blocked destination host")
  if (isBlockedIpv4(host) || isBlockedIpv6(host)) throw new Error("blocked destination address")
}

export const outbound = (input: RequestInfo | URL, init?: RequestInit, proxy?: string | false) =>
  globalThis.fetch(input, { ...init, proxy: proxy === "system" ? undefined : proxy } as RequestInit)

export const outboundPublic = (input: RequestInfo | URL, init?: RequestInit, proxy?: string | false) => {
  assertPublicTarget(input instanceof URL ? input : new URL(input instanceof Request ? input.url : input))
  return outbound(input, init, proxy)
}
