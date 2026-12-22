// The gate over real HTTP (request-gate.ts, in front of serve.ts `app`): the name a request reached the tavern by,
// and the page it came from, decided before any route reads its body. Requests go out as raw HTTP/1.1, so the test
// sets exactly the headers a browser, a rebound page or a command would send, Host included.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fake } from "@effect-tavern/provider"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { scaffold } from "@effect-tavern/runtime/support/author.ts"
import { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { ObjectId } from "@effect-tavern/runtime/src/storage.ts"
import { config, hostNames } from "../src/cli/config.ts"
import { open } from "../src/data.ts"
import { Answered } from "../src/errors.ts"
import { library } from "../src/library.ts"
import { memoryMediaCas } from "../src/media-cas.ts"
import { prepareGate, refuse, type Gate } from "../src/request-gate.ts"
import { handle } from "../src/serve.ts"
import { app, listen } from "../src/listener.ts"
import { explain } from "../src/term/explain.ts"

const KEY = "sk-the-players-own-key"

interface Answer {
  status: number
  headers: Record<string, string>
  body: string
}

/** One request as raw HTTP/1.1, its head exactly `headers` (Host among them), the connection closed after. */
const ask = (port: number, method: string, path: string, headers: Record<string, string>, body = "") =>
  new Promise<Answer>((resolve, reject) => {
    const socket = connect(port, "127.0.0.1")
    const chunks: Buffer[] = []
    socket.on("data", (c: Buffer) => chunks.push(c))
    socket.on("error", reject)
    socket.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8")
      const split = text.indexOf("\r\n\r\n")
      const [statusLine, ...lines] = text.slice(0, split).split("\r\n")
      const head: Record<string, string> = {}
      for (const l of lines) head[l.slice(0, l.indexOf(":")).toLowerCase()] = l.slice(l.indexOf(":") + 1).trim()
      let rest = text.slice(split + 4)
      if (head["transfer-encoding"] === "chunked") {
        let out = ""
        for (;;) {
          const eol = rest.indexOf("\r\n")
          const size = parseInt(rest.slice(0, eol), 16)
          if (!size) break
          out += rest.slice(eol + 2, eol + 2 + size)
          rest = rest.slice(eol + 2 + size + 2)
        }
        rest = out
      }
      resolve({ status: Number(statusLine.split(" ")[1]), headers: head, body: rest })
    })
    const bytes = Buffer.from(body)
    const head = Object.entries({ ...headers, connection: "close", "content-length": String(bytes.byteLength) })
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n")
    socket.write(`${method} ${path} HTTP/1.1\r\n${head}\r\n\r\n`)
    socket.write(bytes)
  })

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const pngHash = new Bun.CryptoHasher("sha256").update(PNG).digest("hex")

/** A tavern on a real port, its page a one-line build, one secret in the vault, one card file in the pool, and a
 *  model that counts its calls. */
const serving = async (gate: Gate, fn: (port: number, calls: () => number) => Promise<void>) => {
  const dist = mkdtempSync(join(tmpdir(), "gate-dist-"))
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>tavern</title>")
  let calls = 0
  const data = open(":memory:")
  data.secrets.put({ id: SecretId.make("k"), name: "K", type: "api_key", value: KEY })
  const lib = library({
    data,
    model: () =>
      fake(() => {
        calls++
        return { text: "" }
      }),
  })
  lib.cards.install(decodeCard(Bun.YAML.parse(scaffold("workshop", "rp"))), { via: "file" })
  const media = memoryMediaCas()
  await media.put(ObjectId.make(pngHash), PNG)
  const server = listen(app(handle(lib), { dist, media, ...gate }), "127.0.0.1", 0)
  try {
    await fn(server.port!, () => calls)
  } finally {
    await server.stop(true)
    rmSync(dist, { recursive: true, force: true })
  }
}

const en: Gate = { bind: "127.0.0.1", hosts: [], lang: "en" }
/** Listening beyond loopback: the port is open to the network (`--bind 0.0.0.0`, a phone on the LAN). */
const lan: Gate = { bind: "0.0.0.0", hosts: [], lang: "en" }
const review = JSON.stringify({ card: decodeCard(Bun.YAML.parse(scaffold("workshop", "rp"))) })
const json = (a: Answer) => JSON.parse(a.body) as { code: string; message: string; host?: string }

test("a cross-site text/plain POST is refused before any model call; the tavern's own page spends", async () => {
  await serving(en, async (port, calls) => {
    const at = `127.0.0.1:${port}`
    const forged = { host: at, origin: "https://evil.example", "content-type": "text/plain" }
    const refused = await ask(port, "POST", "/api/author/review", { ...forged, "sec-fetch-site": "cross-site" }, review)
    // refused plainly: nothing tells the person to list the other site's name
    assert.deepEqual(json(refused), {
      code: "rejected",
      message: "a page at https://evil.example may not reach this tavern",
    })
    // a plain-http origin sends no Sec-Fetch-*: its Origin alone refuses it, as plainly
    const bare = await ask(port, "POST", "/api/author/review", forged, review)
    assert.deepEqual([bare.status, json(bare).code], [403, "rejected"])
    assert.ok(!bare.body.includes("TAVERN_HOSTS"))
    // another page on this machine (another port) is no more the tavern's
    const local = { host: at, origin: "http://127.0.0.1:3000", "content-type": "text/plain" }
    const other = await ask(port, "POST", "/api/author/review", local, review)
    assert.deepEqual([other.status, json(other).code], [403, "rejected"])
    assert.equal(calls(), 0)
    const own = {
      host: at,
      origin: `http://${at}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    }
    assert.notEqual((await ask(port, "POST", "/api/author/review", own, review)).status, 403)
    assert.ok(calls() > 0, "the same request from the tavern's own page reaches the model")
  })
})

test("a rebound name reads no secret, even with no browser header at all", async () => {
  await serving(en, async (port) => {
    const rebound = await ask(port, "GET", "/api/secrets/k/value", { host: `rebound.example:${port}` })
    assert.equal(rebound.status, 403)
    assert.ok(!rebound.body.includes(KEY))
    assert.deepEqual(json(rebound), {
      code: "host-refused",
      host: "rebound.example",
      message:
        "The tavern does not answer to rebound.example. Addresses and localhost reach it; another name could be answered for by a web page or by someone on your network, pointed at this machine, so it counts only once you list it. If rebound.example is yours, start the tavern as TAVERN_HOSTS=rebound.example tavern start (several names separated by commas).",
    })
    // a trailing dot makes no name the tavern's: `com.` is a top-level domain, `example.com.` is example.com
    for (const host of [`com.:${port}`, `rebound.example.:${port}`])
      assert.equal((await ask(port, "GET", "/api/secrets/k/value", { host })).status, 403)
  })
})

test("listening beyond loopback, the tavern's own page works by localhost, a LAN address, a single label, .local and a listed name", async () => {
  await serving({ ...lan, hosts: ["tavern.example.com"] }, async (port) => {
    const page = (origin: string, host: string, browser: Record<string, string> = {}) =>
      Promise.all([
        ask(port, "GET", "/api/secrets/k/value", { host, ...browser }),
        ask(
          port,
          "PUT",
          "/api/personas/p",
          { host, origin, "content-type": "application/json", ...browser },
          '{"name":"P","text":""}',
        ),
        ask(port, "GET", "/", { host, ...browser }),
      ])
    const cases: [string, string, Record<string, string>?][] = [
      [`http://localhost:${port}`, `localhost:${port}`, { "sec-fetch-site": "same-origin" }],
      [`http://[::1]:${port}`, `[::1]:${port}`, { "sec-fetch-site": "same-origin" }],
      [`http://192.168.1.20:${port}`, `192.168.1.20:${port}`], // a phone on the LAN: plain http, no Sec-Fetch-*
      [`http://tavern:${port}`, `tavern:${port}`],
      [`http://studio.local:${port}`, `studio.local:${port}`],
      [`http://Tavern.Example.com:${port}`, `Tavern.Example.com:${port}`],
      // a proxy terminating TLS, the Host kept: the page's origin is https and portless
      ["https://tavern.example.com", "tavern.example.com", { "sec-fetch-site": "same-origin" }],
      // a proxy rewriting Host to the tavern's own address: the listed name stands for the page
      ["https://tavern.example.com", `127.0.0.1:${port}`, { "sec-fetch-site": "same-origin" }],
    ]
    for (const [origin, host, browser] of cases) {
      const [secret, persona, index] = await page(origin, host, browser)
      assert.deepEqual([secret.status, persona.status, index.status], [200, 200, 200], `${origin} via ${host}`)
      assert.equal((JSON.parse(secret.body) as { value: string }).value, KEY)
    }
  })
  // the same rewriting proxy before the name is listed: the page loads, and its first write says how to allow it
  await serving(en, async (port) => {
    const write = await ask(
      port,
      "PUT",
      "/api/personas/p",
      { host: `127.0.0.1:${port}`, origin: "https://tavern.example.com", "sec-fetch-site": "same-origin" },
      '{"name":"P","text":""}',
    )
    assert.equal(write.status, 403)
    assert.match(json(write).message, /TAVERN_HOSTS=tavern\.example\.com tavern start/)
  })
})

test("every capability door, answered or streamed, stands behind the same gate", async () => {
  await serving(en, async (port, calls) => {
    const at = `127.0.0.1:${port}`
    const own = {
      host: at,
      origin: `http://${at}`,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    }
    // the gate refuses from the head alone, so a refused request carries no body: one the server never reads would
    // reset the connection under the answer
    const refused: [string, Record<string, string>, string][] = [
      ["another site's page", { host: at, origin: "https://evil.example", "sec-fetch-site": "cross-site" }, "rejected"],
      ["a no-cors POST, its origin alone", { host: at, origin: "https://evil.example" }, "rejected"],
      ["a same-site page", { host: at, "sec-fetch-site": "same-site" }, "rejected"],
      ["a rebound name, no browser header", { host: `rebound.example:${port}` }, "host-refused"],
      [
        "a rebound page, same-origin to itself",
        { host: `rebound.example:${port}`, origin: `http://rebound.example:${port}`, "sec-fetch-site": "same-origin" },
        "host-refused",
      ],
    ]
    // past the gate the door reads its body, and refuses one that is not its input
    const admitted: [string, Record<string, string>][] = [
      ["the tavern's own page", own],
      ["a command", { host: at, "content-type": "application/json" }],
    ]
    for (const { name, streams } of opsFor(catalog, { surface: "http" })) {
      const path = `/api/capabilities/${name}`
      const door = `${name} (${streams ? "streamed" : "answered"})`
      for (const [who, head, code] of refused) {
        const got = await ask(port, "POST", path, { ...head, "content-type": "text/plain" })
        assert.deepEqual([got.status, json(got).code], [403, code], `${door}, ${who}`)
      }
      for (const [who, head] of admitted) {
        const got = await ask(port, "POST", path, head, '{"nothing":true}')
        assert.equal(got.status, 400, `${door}, ${who}`)
        assert.ok(json(got).message.startsWith(`${name}: `), `${door}, ${who}: ${got.body}`)
      }
    }
    assert.equal(calls(), 0)
    // the tavern's own page with a real input reaches the model
    const input = JSON.stringify({
      prose: `${"雨".repeat(240)}。他的指节攥得发白。`,
      lexicon: [{ id: "k", pattern: "指节.{0,18}?白" }],
    })
    assert.notEqual((await ask(port, "POST", "/api/capabilities/polish", own, input)).status, 403)
    assert.ok(calls() > 0, "the tavern's own page reaches the model")
  })
})

/** The secret by `host`, with no browser header at all: what a rebound page's GET looks like. */
const readBy = async (port: number, host: string) => {
  const got = await ask(port, "GET", "/api/secrets/k/value", { host: `${host}:${port}` })
  assert.equal(got.body.includes(KEY), got.status === 200, `${host}: ${got.status}`)
  return got.status
}

test("listening on loopback alone, a name someone on the network answers for reaches nothing", async () => {
  // mDNS answers .local, LLMNR/NetBIOS or a DHCP search domain a single label, the network's DNS *.localhost and
  // localhost. for a browser that asks it: each would be a way in to a port no one else can reach
  const others = ["tavern-x1.local", "wpad", "evil.localhost", "localhost.", "tavern-x1.local.", "rebound.example"]
  for (const bind of ["127.0.0.1", "127.0.0.2", "localhost", "::1", "[::1]"])
    await serving({ ...en, bind }, async (port) => {
      for (const host of others) assert.equal(await readBy(port, host), 403, `${host} on ${bind}`)
      for (const host of ["localhost", "127.0.0.1", "[::1]", "192.168.1.20"])
        assert.equal(await readBy(port, host), 200, `${host} on ${bind}`)
    })
  // the refusal says how to list it, and a listed name then works
  await serving(en, async (port) => {
    const refused = await ask(port, "GET", "/", { host: `tavern-x1.local:${port}` })
    assert.deepEqual([json(refused).code, json(refused).host], ["host-refused", "tavern-x1.local"])
    assert.match(json(refused).message, /TAVERN_HOSTS=tavern-x1\.local tavern start/)
  })
  await serving({ ...en, hosts: ["tavern-x1.local", "studio", "dev.localhost"] }, async (port) => {
    for (const host of ["tavern-x1.local", "studio", "dev.localhost"]) assert.equal(await readBy(port, host), 200, host)
    for (const host of ["wpad", "evil.localhost", "other.local"]) assert.equal(await readBy(port, host), 403, host)
  })
})

test("listening beyond loopback, a single label and .local pass; *.localhost and other names still need listing", async () => {
  for (const bind of ["0.0.0.0", "::", "192.168.1.20"])
    await serving({ ...lan, bind }, async (port) => {
      for (const host of ["tavern-x1.local", "tavern-x1.local.", "wpad", "localhost", "192.168.1.20"])
        assert.equal(await readBy(port, host), 200, `${host} on ${bind}`)
      for (const host of ["evil.localhost", "localhost.", "wpad.", "rebound.example"])
        assert.equal(await readBy(port, host), 403, `${host} on ${bind}`)
    })
})

test("a command passes with no browser header; an unlisted name is refused with how to allow it", async () => {
  await serving({ ...en, lang: "zh" }, async (port) => {
    const command = await fetch(`http://127.0.0.1:${port}/api/secrets/k/value`)
    assert.deepEqual(await command.json(), { value: KEY })
    const opened = await ask(port, "GET", "/", {
      host: `mybox.example:${port}`,
      accept: "text/html",
      "upgrade-insecure-requests": "1",
    })
    assert.equal(opened.status, 403)
    assert.equal(opened.headers["content-type"], "application/json; charset=utf-8")
    assert.deepEqual(json(opened), {
      code: "host-refused",
      host: "mybox.example",
      message:
        "酒馆不接受用 mybox.example 访问。IP 地址和 localhost 可以直接访问；别的名称可能被某个网页或同一网络里的人指向这台机器，要由你列出才算数。如果 mybox.example 是你自己的，这样启动酒馆：TAVERN_HOSTS=mybox.example tavern start（多个名称用逗号隔开）。",
    })
    // the same name over `--server`: the command words the refusal from its own table
    const trouble = explain(
      new Answered({ status: 403, code: "host-refused", host: "mybox.example", message: json(opened).message }),
      "en",
    )
    assert.equal(trouble.what, "The tavern does not answer to mybox.example")
    assert.match(trouble.next!.join(" "), /TAVERN_HOSTS=mybox\.example tavern start/)
  })
})

test("a card view's opaque sandbox loads its files; a link from another site opens the page, not the API", async () => {
  await serving(en, async (port) => {
    const host = `127.0.0.1:${port}`
    const sandbox = { host, origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" }
    const font = await ask(port, "GET", `/__media/${pngHash}.png`, { ...sandbox, "sec-fetch-dest": "font" })
    assert.equal(font.status, 200)
    const picture = await ask(port, "GET", `/__media/${pngHash}.png`, {
      host,
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "no-cors",
      "sec-fetch-dest": "image",
    })
    assert.equal(picture.status, 200)
    // the sandbox reaches nothing else of the tavern
    assert.equal((await ask(port, "GET", "/api/secrets/k/value", sandbox)).status, 403)
    // a card file by a rebound name: still the name that decides
    assert.equal((await ask(port, "GET", `/__media/${pngHash}.png`, { host: `rebound.example:${port}` })).status, 403)
    // and a card file is only read: no other method passes for it
    assert.equal((await ask(port, "POST", `/__media/${pngHash}.png`, { ...sandbox })).status, 403)

    const link = { host, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-user": "?1" }
    const opened = await ask(port, "GET", "/stories/3", { ...link, "sec-fetch-dest": "document" })
    assert.equal(opened.status, 200)
    assert.match(opened.body, /<title>tavern<\/title>/)
    assert.equal(
      (await ask(port, "GET", "/", { host, "sec-fetch-site": "none", "sec-fetch-mode": "navigate" })).status,
      200,
    )
    // framed by another site, or a link straight at the API: refused
    assert.equal((await ask(port, "GET", "/", { ...link, "sec-fetch-dest": "iframe" })).status, 403)
    assert.equal(
      (await ask(port, "GET", "/api/secrets/k/value", { ...link, "sec-fetch-dest": "document" })).status,
      403,
    )
    // a form posted from another site navigates too, and carries its origin
    const form = { ...link, "sec-fetch-dest": "document", origin: "https://evil.example" }
    assert.equal((await ask(port, "POST", "/", form)).status, 403)
  })
})

test("a malformed Host or Origin is refused, never a 500", async () => {
  await serving(en, async (port) => {
    const at = `127.0.0.1:${port}`
    for (const host of ["127.0.0.1:99999", "[zz]:1", "user@127.0.0.1", "127.0.0.1/x", "", "a..b"]) {
      const got = await ask(port, "GET", "/api/secrets/k/value", { host })
      assert.ok(got.status === 400 || got.status === 403, `${JSON.stringify(host)}: ${got.status}`)
      assert.ok(!got.body.includes(KEY))
    }
    for (const origin of ["null", "not a url", "mygo://localhost", "http://", "file:///etc"]) {
      const got = await ask(port, "POST", "/api/author/review", { host: at, origin }, review)
      assert.equal(got.status, 403, origin)
      assert.equal(json(got).code, "rejected")
    }
    const site = await ask(port, "GET", "/api/secrets/k/value", { host: at, "sec-fetch-site": "same-site" })
    assert.equal(site.status, 403)
  })
})

test("TAVERN_HOSTS: bare names, comma-separated, checked", () => {
  assert.deepEqual(hostNames(" Tavern.Example.com, ,b.local "), ["tavern.example.com", "b.local"])
  assert.deepEqual(hostNames(undefined), [])
  for (const bad of ["http://tavern.example.com", "tavern.example.com:443", "*.example.com", "a/b", "-a.example"])
    assert.throws(() => hostNames(bad), /is not a host name/, bad)
  const world = (env: Record<string, string>) => ({
    env,
    home: "/home/p",
    cwd: "/work",
    out: { write() {} },
    err: { write() {} },
  })
  assert.deepEqual(config({}, world({ TAVERN_HOSTS: "a.example,b.example" })).hosts, ["a.example", "b.example"])
  assert.deepEqual(config({}, world({})).hosts, [])
  assert.throws(() => config({}, world({ TAVERN_HOSTS: "https://a.example" })), /TAVERN_HOSTS=https:\/\/a\.example/)
})

test("prepareGate and fast-path Host/Origin parsing preserve exact security parity", async () => {
  const req = (headers: Record<string, string>, method = "GET") =>
    new Request("http://127.0.0.1/api/host", { method, headers })
  const loop = prepareGate({ bind: "127.0.0.1", hosts: ["tavern.example.com"], lang: "en" })
  const ipv6Loop = prepareGate({ bind: "::1", hosts: [], lang: "en" })
  const mappedLoop = prepareGate({ bind: "::ffff:127.0.0.2", hosts: [], lang: "en" })
  const lanGate = prepareGate({ bind: "0.0.0.0", hosts: ["tavern.example.com"], lang: "en" })

  assert.equal(loop.isLoopbackBind, true)
  assert.equal(ipv6Loop.isLoopbackBind, true)
  assert.equal(mappedLoop.isLoopbackBind, true)
  assert.equal(lanGate.isLoopbackBind, false)

  // Default port 80 normalization & uppercase Host/Origin parity
  const validCases: Record<string, string>[] = [
    { host: "127.0.0.1:80", origin: "http://127.0.0.1" },
    { host: "127.0.0.1:080", origin: "http://127.0.0.1" },
    { host: "LOCALHOST:80", origin: "http://localhost" },
    { host: "[::1]:80", origin: "http://[::1]" },
    { host: "[::1]:4123", origin: "http://[::1]:4123" },
    { host: "Tavern.Example.COM:443", origin: "https://tavern.example.com" },
    { host: "127.0.0.1:4123", origin: "https://tavern.example.com", "sec-fetch-site": "same-origin" },
    { host: "tavern.example.com.", origin: "https://tavern.example.com." },
    { host: "[2001:db8::1]:8080", origin: "http://[2001:db8::1]:8080" },
  ]
  for (const headers of validCases) {
    assert.equal(refuse(req(headers, "POST"), "api", loop), undefined, JSON.stringify(headers))
  }

  // https:// default port 443 does NOT match http Host with explicit :443 when unlisted
  const port443 = refuse(req({ host: "127.0.0.1:443", origin: "https://127.0.0.1:443" }, "POST"), "api", loop)
  assert.equal(port443?.status, 403)

  // Invalid IPv4 octets, invalid ports, and unlisted hosts are always refused
  for (const badHost of [
    "192.168.1.256",
    "127.0.0.1:65536",
    "[::1]:65536",
    "127.0.0.1:",
    "127.0.0.1:abc",
    "a..b",
    "",
  ]) {
    const res = refuse(req({ host: badHost }), "api", loop)
    assert.equal(res?.status, 403, `badHost=${badHost}`)
  }

  // Single-label and .local refused on loopback, allowed on LAN bind
  for (const host of ["studio", "box.local", "box.local."]) {
    assert.equal(refuse(req({ host }), "api", loop)?.status, 403, `loop ${host}`)
    assert.equal(refuse(req({ host }), "api", lanGate), undefined, `lan ${host}`)
  }

  // Non-canonical IPv4 spellings still resolve through URL fallback and are allowed as addresses
  assert.equal(refuse(req({ host: "0177.0.0.1:4123" }), "api", loop), undefined)
  assert.equal(refuse(req({ host: "127.1:4123" }), "api", loop), undefined)
})
