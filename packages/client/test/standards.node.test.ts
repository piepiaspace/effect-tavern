// Mechanical client invariants: zero `!important` in stylesheets (cascade order via `@layer` owns specificity) and
// Solid 2.0 runtime/diagnostics packages pinned to the exact same version.
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import stylelint from "stylelint"
import { test } from "vite-plus/test"

const clientDir = join(import.meta.dirname, "..")
const srcDir = join(clientDir, "src")

test("client stylesheets override @ui-sdk via @layer without !important", () => {
  const cssFiles = readdirSync(srcDir, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".css"))
  const hits: string[] = []
  for (const rel of cssFiles) {
    const raw = readFileSync(join(srcDir, rel), "utf8")
    const stripped = raw.replaceAll(/\/\*[\s\S]*?\*\//g, "")
    if (/!\s*important\b/i.test(stripped)) hits.push(rel)
  }
  assert.deepEqual(hits, [], `unexpected !important in: ${hits.join(", ")}`)
})

test("solid-js, @solidjs/web, and @solidjs/diagnostics are pinned to the same version", () => {
  const pkg = JSON.parse(readFileSync(join(clientDir, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  const solid = deps["solid-js"]
  const web = deps["@solidjs/web"]
  const diagnostics = deps["@solidjs/diagnostics"]
  assert.ok(solid && web && diagnostics, "expected solid-js, @solidjs/web, and @solidjs/diagnostics in package.json")
  assert.equal(web, solid, `@solidjs/web (${web}) must match solid-js (${solid})`)
  assert.equal(diagnostics, solid, `@solidjs/diagnostics (${diagnostics}) must match solid-js (${solid})`)
})

test("a :hover never moves or resizes the element it hovers", async () => {
  const hits = async (code: string) =>
    (
      await stylelint.lint({
        code,
        config: {
          plugins: [join(clientDir, "stylelint-hover-geometry.js")],
          rules: { "tavern/no-hover-geometry": true },
        },
      })
    ).results[0].warnings.length
  const cases: [string, number][] = [
    [".a:hover { translate: 0 -1px }", 1],
    [".a { &:hover { margin-top: 2px } }", 1],
    [".a:is(.b:hover) { width: 3rem }", 1],
    [".x:is(.a:hover .child) { width: 3rem }", 0],
    [".a:hover::after { translate: 0 -2px }", 0],
    [".a:hover { background: red }", 0],
    [".a:hover .b { translate: 2px 0 }", 0],
    [".a { &:hover .b { scale: 1.1 } }", 0],
    [".a:has(> .b:hover) > .c { scale: 1.02 }", 0],
    [".a:not(:hover) { translate: 0 4px }", 0],
    ["@media (prefers-reduced-motion: reduce) { .a:hover { translate: 0 0 } }", 0],
  ]
  for (const [code, n] of cases) assert.equal(await hits(code), n, code)
})
