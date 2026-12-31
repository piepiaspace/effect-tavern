// Every public subpath of the SDK bundled for a browser: none drags in Node, Bun or SQLite, and only `/sandbox` carries
// the QuickJS sandbox (its WebAssembly is the caller's to load, so no subpath bundles a byte of it). A subpath that asks
// no model carries no model driver (`ai`, `@ai-sdk/*`, `zod`) and stays small, measured as a caller's bundler ships
// it: minified, `effect` the caller's own.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import pkg from "../package.json" with { type: "json" }

const subpaths = Object.entries(pkg.exports)

test.each(subpaths)("%s bundles for a browser with no Node, Bun, SQLite or WebAssembly", async (subpath, source) => {
  const built = await Bun.build({
    entrypoints: [new URL(`../${source}`, import.meta.url).pathname],
    target: "browser",
    format: "esm",
  })
  assert.ok(built.success, built.logs.map((log) => log.message).join("\n"))
  const code = (await Promise.all(built.outputs.map((o) => o.text()))).join("\n")
  // Bun marks a polyfilled platform module `// node:path`; a loaded one is an import of it
  assert.ok(!/^\s*\/\/ (?:node|bun):/m.test(code), `${subpath}: a node: or bun: module is bundled`)
  assert.ok(
    !/(?:\brequire\s*\(|\bimport\s*\(|\bfrom)\s*["'](?:node|bun):/.test(code),
    `${subpath}: a node: or bun: module is loaded`,
  )
  assert.ok(!/sqlite/i.test(code), `${subpath}: SQLite is bundled`)
  // the module is the caller's to load: no subpath carries its bytes (a WebAssembly binary opens \0asm, AGFzbQ in base64)
  assert.ok(!built.outputs.some((o) => o.path.endsWith(".wasm")), `${subpath}: a .wasm file is emitted`)
  assert.ok(!/AGFzbQ|\\0asm/.test(code), `${subpath}: WebAssembly is bundled`)
  assert.equal(/quickjs-wasi|QuickJS\.create/.test(code), subpath === "./sandbox", `${subpath}: QuickJS`)
})

/** The subpaths that ask no model, and what each may weigh. The prompt compiler carries every stage's own document
 *  code (the stage and the compiler call the same functions) and none of their runs (no engine, no door it does not
 *  open), and the role contracts those stages run by, so it weighs more than a door to a tavern: narrate's document alone (the request, the state's schema, the
 *  layers, the prompts) is some 93 KB of it, and the fold every reader of a story's state lands through (its completion of
 *  what card.logic owns, state-authority.ts) some 4 KB more. Creator schema descriptions add about 1 KB for the same schemas at the API seam. */
const modelFree: Record<string, number> = {
  ".": 100_000,
  "./world": 100_000,
  "./world/effect": 100_000,
  "./prompt": 204_000, // 203 KB: roles, inputPhase/slot-aware theater schemas, stage traces, the chronicle and recalled turns
  "./prompt/effect": 204_000,
  "./frontend": 420_000, // a view's TypeScript stripped in the page (sucrase, ~200 KB) + HTML5 parser (parse5, ~160 KB)
  "./frontend/host": 210_000, // host + parse5 HTML5 document assembly with no TypeScript transpiler
}

test.each(Object.entries(modelFree))(
  "%s carries no model driver and stays under its weight",
  async (subpath, limit) => {
    const source = pkg.exports[subpath as keyof typeof pkg.exports]
    const built = await Bun.build({
      entrypoints: [new URL(`../${source}`, import.meta.url).pathname],
      target: "browser",
      format: "esm",
      minify: true,
      external: ["effect", "effect/*"],
      metafile: true,
    })
    assert.ok(built.success, built.logs.map((log) => log.message).join("\n"))
    const drivers = Object.keys(built.metafile?.inputs ?? {}).filter((id) =>
      /node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?(?:ai|@ai-sdk\/[^/]+|zod)\//.test(id),
    )
    assert.deepEqual(drivers, [], `${subpath}: a model driver is bundled`)
    const bytes = built.outputs.reduce((total, output) => total + output.size, 0)
    assert.ok(bytes < limit, `${subpath}: ${bytes} bytes, over ${limit}`)
  },
)

test("packed dist/ types pass strict consumer compilation with types: [] and no internal imports", async () => {
  const pkgDir = new URL("..", import.meta.url).pathname
  const proc = Bun.spawn(["bun", "run", "build"], { cwd: pkgDir, stdout: "pipe", stderr: "pipe" })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  assert.equal(exitCode, 0, `${stdout}\n${stderr}`)
  const distPkg = (await Bun.file(new URL("../dist/package.json", import.meta.url)).json()) as {
    exports: Record<string, unknown>
  }
  assert.deepEqual(Object.keys(distPkg.exports), Object.keys(pkg.exports))
})
