// `bun tools/blood/bench/main.ts KERNELS`: measure in Bun. With a third argument it writes the page a browser measures
// in, and with `CHROME=<binary>` it also opens that page there and prints what comes back.
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(import.meta.dirname, "../../..")
const [dir, page] = process.argv.slice(2)
// The index and its ranking are private to docs.ts; the bench reads them from the same source, one export line added.
// `docs-cjk` is that source again with CJK characters and pairs among its terms: what the same reach costs without WASM.
const DOCS = join(root, "packages/runtime/src/catalog/docs.ts")
const CJK = `
  for (const [run] of text.matchAll(/[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]+/gu)) {
    const chars = [...run]
    chars.forEach((c, i) => out.push(c, ...(i ? [chars[i - 1] + c] : [])))
  }
  return out
}

interface Entry`
const reach = {
  name: "docs-internals",
  setup(build: Bun.PluginBuilder) {
    const source = async () => `${await Bun.file(DOCS).text()}\nexport { indexOf, rank }\n`
    build.onLoad({ filter: /catalog\/docs\.ts$/ }, async () => ({ contents: await source(), loader: "ts" }))
    build.onLoad({ filter: /bench\/docs-cjk\.ts$/ }, async () => {
      const [before, after] = (await source()).split("\n  return out\n}\n\ninterface Entry")
      if (after === undefined) throw new Error("docs.ts: tokens() is not where the bench expects it")
      // the text loads from this folder, so what it imports is named from its own
      const contents = (before + CJK + after).replaceAll(
        /(from |import\()"([^"]+)"/g,
        (_, how: string, id: string) => `${how}"${Bun.resolveSync(id, dirname(DOCS))}"`,
      )
      return { contents, loader: "ts" }
    })
  },
}
const wasm = (name: string) => Bun.file(join(dir, name)).bytes()
const { PAGES } = await import("../../../packages/runtime/src/catalog/docs-corpus.ts")
const code = await Bun.file(join(root, "packages/client/src/markdown.ts")).text()

if (page) {
  const built = await Bun.build({
    entrypoints: [join(import.meta.dirname, "page.ts")],
    plugins: [reach],
    target: "browser",
    minify: true,
  })
  if (!built.success) throw new AggregateError(built.logs, "the page did not build")
  const input = JSON.stringify({
    search: Buffer.from(await wasm("search.wasm")).toString("base64"),
    prose: Buffer.from(await wasm("prose.wasm")).toString("base64"),
    pages: PAGES,
    code,
  })
  const inline = (js: string) => js.replaceAll("</script", "<\\/script")
  await Bun.write(
    page,
    `<!doctype html><meta charset="utf-8"><body><script>const INPUT=${inline(input)}</script><script type="module">${inline(await built.outputs[0].text())}</script>`,
  )
  const chrome = process.env.CHROME
  if (chrome) {
    const told = Promise.withResolvers<string>()
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (req) => {
        if (req.method === "POST") told.resolve(await req.text())
        return new Response(req.method === "POST" ? null : Bun.file(page))
      },
    })
    const profile = await mkdtemp(join(tmpdir(), "blood-pilot-"))
    const browser = Bun.spawn(
      [chrome, "--headless=new", "--no-sandbox", `--user-data-dir=${profile}`, server.url.href],
      { stdout: "ignore", stderr: "ignore" },
    )
    const report = await Promise.race([told.promise, Bun.sleep(240_000).then(() => "FAILED timed out")])
    browser.kill()
    await server.stop(true)
    console.log(report)
    if (report.startsWith("FAILED")) process.exit(1)
  }
} else {
  Bun.plugin(reach)
  const { print, run } = await import("./run.ts")
  const report = await run({ search: await wasm("search.wasm"), prose: await wasm("prose.wasm"), pages: PAGES, code })
  console.log(print(`Bun ${Bun.version} (JavaScriptCore)`, report))
}
