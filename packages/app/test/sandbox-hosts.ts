// Run with verify:sandbox to exercise the shipped page assets and a standalone Bun executable.
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { bundleSandbox } from "../web/bundle.ts"

const chrome =
  process.env.CHROME ??
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
if (!existsSync(chrome)) throw new Error("verify:sandbox requires Chromium. Set CHROME to its executable.")
const at = (path: string) => fileURLToPath(new URL(path, import.meta.url))

async function binary(root: string) {
  const asset = join(root, "index.html")
  await Bun.write(asset, "<title>asset</title>")
  for (const mode of ["jit", "aot"] as const) {
    const dir = join(root, `isolated-${mode}`)
    await mkdir(dir)
    const executable = join(dir, process.platform === "win32" ? `sandbox-${mode}.exe` : `sandbox-${mode}`)
    const built = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        ...(mode === "aot" ? ["--aot"] : []),
        at("../../server/test/sandbox-binary.ts"),
        at("../../server/src/sandbox-worker.ts"),
        "--asset",
        asset,
        "--outfile",
        executable,
      ],
      { cwd: root },
    )
    assert.equal(built.exitCode, 0, `${mode}: ${built.stderr.toString()}`)
    const run = Bun.spawnSync([executable], { cwd: dir, timeout: 15000 })
    assert.equal(run.exitCode, 0, `${mode}: ${run.stderr.toString()}`)
    assert.equal(run.stdout.toString().trim(), "binary-host", mode)
  }
}

async function page(root: string) {
  const [assets, smoke] = await Promise.all([
    bundleSandbox(root),
    Bun.build({ entrypoints: [at("./sandbox-page.ts")], target: "browser", format: "esm" }),
  ])
  for (const build of [assets, smoke]) assert.ok(build.success, build.logs.map(String).join("\n"))
  const script = await smoke.outputs[0].text()
  const result = Promise.withResolvers<string>()
  const files = new Map(assets.outputs.map((o) => [basename(o.path), Bun.file(o.path)]))
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const path = new URL(req.url).pathname
      if (path === "/result") {
        result.resolve(await req.text())
        return new Response(null, { status: 204 })
      }
      if (path === "/smoke.js") return new Response(script, { headers: { "content-type": "text/javascript" } })
      const file = files.get(path.slice(1))
      if (file) return new Response(file)
      if (path !== "/") return new Response(null, { status: 404 })
      return new Response(
        `<title>host-page</title><script type="module">
        try {
          const {preparePageSandbox} = await import("/sandbox.js");
          const {smoke} = await import("/smoke.js");
          const result = await smoke(await preparePageSandbox());
          await fetch("/result", {method:"POST", body:JSON.stringify(result)});
        } catch(e) { await fetch("/result",{method:"POST",body:JSON.stringify({error:String(e)})}); }
      </script>`,
        { headers: { "content-type": "text/html" } },
      )
    },
  })
  const proc = Bun.spawn(
    [
      chrome,
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--disable-background-networking",
      "--user-data-dir=" + join(root, "chrome"),
      server.url.href,
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  const timer = setTimeout(() => result.reject(new Error("Browser sandbox did not finish")), 20000)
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
  }
}

const root = await mkdtemp(join(tmpdir(), "tavern sandbox "))
try {
  await binary(root)
  console.log("Compiled Bun Worker passed")
  await page(root)
  console.log("MyGo page assets passed in Chromium")
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 3 })
}
