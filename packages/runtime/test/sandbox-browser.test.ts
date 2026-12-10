// Exercise the actual web main thread and Web Worker transport, including the
// common WebView case where cross-origin isolation / SharedArrayBuffer is absent.
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "vite-plus/test"

const chrome =
  process.env.CHROME ??
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

test.skipIf(!existsSync(chrome))(
  "headless Chromium runs the pure fold and both code-mode launchers",
  async () => {
    const bundle = async (entry: string) => {
      const build = await Bun.build({
        entrypoints: [new URL(entry, import.meta.url).pathname],
        target: "browser",
        format: "esm",
      })
      assert.ok(build.success, build.logs.map((log) => log.message).join("\n"))
      return build.outputs[0].text()
    }
    const [page, worker] = await Promise.all([bundle("./sandbox-browser-entry.ts"), bundle("../src/sandbox/worker.ts")])
    const result = Promise.withResolvers<string>()
    const wasm = Bun.file(new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")))
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const path = new URL(req.url).pathname
        if (path === "/result") {
          result.resolve(await req.text())
          return new Response(null, { status: 204 })
        }
        if (path === "/quickjs.wasm") return new Response(wasm)
        if (path === "/worker.js" || path === "/page.js")
          return new Response(path === "/worker.js" ? worker : page, { headers: { "content-type": "text/javascript" } })
        return new Response('<title>host-page</title><script type="module" src="/page.js"></script>', {
          headers: { "content-type": "text/html" },
        })
      },
    })
    const profile = mkdtempSync(join(tmpdir(), "tavern-sandbox-chrome-"))
    const proc = Bun.spawn(
      [
        chrome,
        "--headless=new",
        "--disable-gpu",
        "--no-sandbox",
        "--disable-background-networking",
        "--user-data-dir=" + profile,
        server.url.href,
      ],
      { stdout: "ignore", stderr: "ignore" },
    )
    const timer = setTimeout(() => result.reject(new Error("Chromium sandbox page did not finish")), 15000)
    try {
      const raw = await Promise.race([
        result.promise,
        proc.exited.then((code) => {
          throw new Error(`Chromium exited ${code}`)
        }),
      ])
      const data = JSON.parse(raw)
      assert.equal(data.error, undefined, raw)
      assert.deepEqual(data.one, data.again)
      assert.deepEqual(data.one.slice(0, 2), [20, 1])
      assert.equal(data.result.length, 2)
      for (const r of data.result) {
        assert.deepEqual(r.value, ["host-page", "undefined", "undefined"])
        assert.match(r.stalled, /cannot settle/)
      }
    } finally {
      clearTimeout(timer)
      proc.kill()
      await proc.exited
      await server.stop(true)
      rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
    }
  },
  20000,
)
