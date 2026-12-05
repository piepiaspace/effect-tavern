import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { createSystemProxyResolver } from "../src/proxy-host.ts"
import {
  createWorkerLookupRunner,
  firstSupportedProxy,
  isWindowsBypassed,
  lookupSystemProxy,
  lookupSystemProxyAsync,
  lookupSystemProxyInWorker,
  normalizeProxyUri,
  parseWindowsProxyList,
  parseWindowsStaticProxy,
} from "../src/system-proxy.ts"

test("lookupSystemProxy runs synchronously and asynchronously on current OS without error", async () => {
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

  const asyncResult = await lookupSystemProxyAsync("https://example.com")
  assert.equal(asyncResult, result)

  const workerResult = await lookupSystemProxyInWorker("https://example.com")
  assert.equal(workerResult, result)
})

test("firstSupportedProxy filters GIO / CFNetwork URI lists and distinguishes direct:// from unsupported-only", () => {
  assert.equal(firstSupportedProxy([]), "")
  assert.equal(firstSupportedProxy(["direct://"]), "")
  assert.equal(firstSupportedProxy(["direct://", "http://proxy.test:8080"]), "")
  assert.equal(firstSupportedProxy(["DIRECT"]), "")
  assert.equal(firstSupportedProxy(["socks4://proxy.test:1080", "direct://"]), "")
  assert.equal(firstSupportedProxy(["socks4://old.test:1080", "socks://proxy.test:1080"]), "socks5://proxy.test:1080")
  assert.equal(firstSupportedProxy(["socks5h://proxy.test:1080"]), "socks5h://proxy.test:1080")
  assert.equal(
    firstSupportedProxy(["ftp://skip.test:21", "http://user:pass@proxy.test:8080/ignored"]),
    "http://user:pass@proxy.test:8080",
  )
  assert.throws(
    () => firstSupportedProxy(["socks4://proxy.test:1080"]),
    /unsupported system proxy: socks4:\/\/proxy\.test:1080/,
  )
  assert.throws(
    () => firstSupportedProxy(["not a url", "ftp://only-ftp.test:21"]),
    /unsupported system proxy: not a url/,
  )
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

test("Windows bypass list matching handles wildcards, CIDRs, <local>, scheme, and port", () => {
  assert.equal(isWindowsBypassed("<local>", new URL("http://intranet/v1")), true)
  assert.equal(isWindowsBypassed("<local>", new URL("https://api.example.com/v1")), false)
  assert.equal(isWindowsBypassed("<local>", new URL("http://10.0.0.1/v1")), false)
  assert.equal(isWindowsBypassed("*.corp.test", new URL("https://sub.corp.test/v1")), true)
  assert.equal(isWindowsBypassed(".corp.test", new URL("https://sub.corp.test/v1")), true)
  assert.equal(isWindowsBypassed("10.*", new URL("https://10.2.3.4/v1")), true)
  assert.equal(isWindowsBypassed("10.0.0.0/8", new URL("https://10.2.3.4/v1")), true)
  assert.equal(isWindowsBypassed("10.0.0.0/8", new URL("https://192.168.1.1/v1")), false)
  assert.equal(isWindowsBypassed("fd00::/8", new URL("https://[fd12::1]/v1")), true)

  // Scheme and port matching
  assert.equal(isWindowsBypassed("http://api.test:8080", new URL("http://api.test:8080/path")), true)
  assert.equal(isWindowsBypassed("http://api.test:8080", new URL("https://api.test:9443/path")), false)
  assert.equal(isWindowsBypassed("http://api.test:8080", new URL("https://api.test:8080/path")), false)
  assert.equal(isWindowsBypassed("http://api.test:8080", new URL("http://api.test:9443/path")), false)
  assert.equal(isWindowsBypassed("http://api.test:80", new URL("http://api.test/path")), true)
  assert.equal(isWindowsBypassed("https://api.test:443", new URL("https://api.test/path")), true)
  assert.equal(isWindowsBypassed("api.test:8443", new URL("https://api.test:8443/path")), true)
  assert.equal(isWindowsBypassed("api.test:8443", new URL("https://api.test/path")), false)
  assert.equal(isWindowsBypassed("[::1]:8080", new URL("http://[::1]:8080/path")), true)
  assert.equal(isWindowsBypassed("[::1]:8080", new URL("http://[::1]:9090/path")), false)
  assert.equal(isWindowsBypassed("[::1]", new URL("http://[::1]:9090/path")), true)
  assert.equal(isWindowsBypassed("::1", new URL("http://[::1]:9090/path")), true)
  assert.equal(
    isWindowsBypassed("http://intranet.test:8080;<-loopback>", new URL("http://intranet.test:8080/v1")),
    true,
  )
  assert.equal(isWindowsBypassed("http://intranet.test:8080;<-loopback>", new URL("https://intranet.test/v1")), false)

  assert.equal(
    parseWindowsStaticProxy("127.0.0.1:7890", "*.corp.test;<local>", new URL("https://sub.corp.test/v1")),
    "",
  )
  assert.equal(
    parseWindowsStaticProxy("127.0.0.1:7890", "*.corp.test;<local>", new URL("https://api.example.com/v1")),
    "http://127.0.0.1:7890",
  )
})

test("createSystemProxyResolver deduplicates in-flight lookups and preserves explicit errors", async () => {
  const noEnv = () => ({})
  let calls = 0
  const gate = Promise.withResolvers<string>()
  const resolve = createSystemProxyResolver(
    async () => {
      calls++
      return gate.promise
    },
    "linux",
    30_000,
    noEnv,
  )

  const target = new URL("https://api.example.com/v1/chat")
  const p1 = resolve(target)
  const p2 = resolve(target)
  assert.equal(calls, 1)
  gate.resolve("http://proxy.test:7890")
  assert.deepEqual(await Promise.all([p1, p2]), ["http://proxy.test:7890", "http://proxy.test:7890"])
  // Subsequent call hits cache.
  assert.equal(await resolve(target), "http://proxy.test:7890")
  assert.equal(calls, 1)

  // Unsupported proxy error must propagate instead of falling back to direct.
  const unsupported = createSystemProxyResolver(
    async () => {
      throw new Error("unsupported system proxy: socks4://proxy.test:1080")
    },
    "linux",
    30_000,
    noEnv,
  )
  await assert.rejects(
    () => unsupported(new URL("https://api.example.com/v1")),
    /unsupported system proxy: socks4:\/\/proxy\.test:1080/,
  )

  // PAC sentinel must still throw the explicit manual-proxy error.
  const pac = createSystemProxyResolver(async () => "pac", "darwin", 30_000, noEnv)
  await assert.rejects(
    () => pac(new URL("https://api.example.com/v1")),
    /Automatic proxy settings require a manual proxy address in Tavern/,
  )
})

test("createWorkerLookupRunner times out, terminates stuck worker, and respawns cleanly", async () => {
  let spawns = 0
  const stuckUrl = URL.createObjectURL(
    new Blob(
      [
        `self.onmessage = () => {
          // Intentionally hang without replying.
        }`,
      ],
      { type: "application/javascript" },
    ),
  )
  const fastUrl = URL.createObjectURL(
    new Blob(
      [
        `self.onmessage = (event) => {
          self.postMessage({ id: event.data.id, ok: true, result: { kind: "linux", uris: ["http://proxy.test:7890"] } })
        }`,
      ],
      { type: "application/javascript" },
    ),
  )
  try {
    const run = createWorkerLookupRunner(() => {
      spawns++
      return new Worker(spawns === 1 ? stuckUrl : fastUrl)
    })
    await assert.rejects(() => run(new URL("https://example.com/"), 50), /system proxy lookup timed out/)
    assert.equal(spawns, 1)

    // Next lookup must respawn a fresh worker instead of staying wedged.
    const res = await run(new URL("https://example.com/"), 1_000)
    assert.equal(spawns, 2)
    assert.deepEqual(res, { kind: "linux", uris: ["http://proxy.test:7890"] })
  } finally {
    URL.revokeObjectURL(stuckUrl)
    URL.revokeObjectURL(fastUrl)
  }
})
