// Every public subpath of the SDK bundled for a browser: none drags in Node, Bun or SQLite, and only `/sandbox` carries
// the QuickJS sandbox (its WebAssembly is the caller's to load, so no subpath bundles a byte of it).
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
