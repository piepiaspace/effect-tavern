import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import {
  firstSupportedProxy,
  isWindowsBypassed,
  lookupSystemProxy,
  normalizeProxyUri,
  parseWindowsProxyList,
  parseWindowsStaticProxy,
} from "../src/system-proxy.ts"

test("lookupSystemProxy runs synchronously on current OS without error", () => {
  const result = lookupSystemProxy("https://example.com")
  assert.equal(typeof result, "string")
  if (result !== "" && result !== "pac") {
    const parsed = new URL(result)
    assert.ok(parsed.hostname.length > 0)
    assert.ok(["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol))
  }
  // Repeated lookups should stay clean and consistent (no CFRelease double-free or leaks).
  const second = lookupSystemProxy(new URL("http://example.com/path"))
  assert.equal(typeof second, "string")
})

test("firstSupportedProxy filters GIO / CFNetwork URI lists", () => {
  assert.equal(firstSupportedProxy([]), "")
  assert.equal(firstSupportedProxy(["direct://"]), "")
  assert.equal(firstSupportedProxy(["direct://", "http://proxy.test:8080"]), "")
  assert.equal(firstSupportedProxy(["DIRECT"]), "")
  assert.equal(firstSupportedProxy(["socks4://old.test:1080", "socks://proxy.test:1080"]), "socks5://proxy.test:1080")
  assert.equal(firstSupportedProxy(["socks5h://proxy.test:1080"]), "socks5h://proxy.test:1080")
  assert.equal(
    firstSupportedProxy(["ftp://skip.test:21", "http://user:pass@proxy.test:8080/ignored"]),
    "http://user:pass@proxy.test:8080",
  )
  assert.equal(firstSupportedProxy(["not a url", "ftp://only-ftp.test:21"]), "")
  assert.deepEqual(normalizeProxyUri("direct://"), { proxy: "", direct: true })
})

test("Windows proxy list parsing handles uniform, per-scheme, and SOCKS entries", () => {
  assert.equal(parseWindowsProxyList("127.0.0.1:7890", "https"), "http://127.0.0.1:7890")
  assert.equal(parseWindowsProxyList("http=127.0.0.1:8080;https=127.0.0.1:8443", "https"), "http://127.0.0.1:8443")
  assert.equal(parseWindowsProxyList("http=127.0.0.1:8080;https=127.0.0.1:8443", "http"), "http://127.0.0.1:8080")
  assert.equal(parseWindowsProxyList("socks=127.0.0.1:1080", "https"), "socks5://127.0.0.1:1080")
  assert.equal(parseWindowsProxyList("http=127.0.0.1:8080;socks=127.0.0.1:1080", "https"), "socks5://127.0.0.1:1080")
  assert.equal(parseWindowsProxyList("https=https://secure.proxy.test:8443", "https"), "https://secure.proxy.test:8443")
  assert.equal(parseWindowsProxyList("https=https://secure.proxy.test:443", "https"), "https://secure.proxy.test")
  assert.equal(parseWindowsProxyList("", "https"), "")
})

test("Windows bypass list matching handles wildcards, CIDRs, and <local>", () => {
  assert.equal(isWindowsBypassed("<local>", "intranet"), true)
  assert.equal(isWindowsBypassed("<local>", "api.example.com"), false)
  assert.equal(isWindowsBypassed("<local>", "10.0.0.1"), false)
  assert.equal(isWindowsBypassed("*.corp.test", "sub.corp.test"), true)
  assert.equal(isWindowsBypassed(".corp.test", "sub.corp.test"), true)
  assert.equal(isWindowsBypassed("10.*", "10.2.3.4"), true)
  assert.equal(isWindowsBypassed("10.0.0.0/8", "10.2.3.4"), true)
  assert.equal(isWindowsBypassed("10.0.0.0/8", "192.168.1.1"), false)
  assert.equal(isWindowsBypassed("fd00::/8", "fd12::1"), true)
  assert.equal(isWindowsBypassed("http://intranet.test:8080;<-loopback>", "intranet.test"), true)

  assert.equal(
    parseWindowsStaticProxy("127.0.0.1:7890", "*.corp.test;<local>", new URL("https://sub.corp.test/v1")),
    "",
  )
  assert.equal(
    parseWindowsStaticProxy("127.0.0.1:7890", "*.corp.test;<local>", new URL("https://api.example.com/v1")),
    "http://127.0.0.1:7890",
  )
})
