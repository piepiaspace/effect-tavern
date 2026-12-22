// The test gates (tools/oxlint/tavern) through the real linter, on every way a test is registered: each case is a file
// of its own, so a strong test or a legal delay beside it cannot cover for the one under test. A form a gate stops
// seeing fails here.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterAll, beforeAll, test } from "vite-plus/test"

const head = `import assert from "node:assert/strict"
import { it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { afterAll, beforeAll, describe, test } from "vite-plus/test"
test("strong", () => { assert.equal(run(), 1) })
`
/** One body, in each form a test takes here. */
const forms = (body: string): Record<string, string> => ({
  test: `test("x", async () => { ${body} })`,
  "test.each": `test.each([1])("x", async () => { ${body} })`,
  "test.skipIf": `test.skipIf(off)("x", async () => { ${body} })`,
  describe: `describe("x", () => { test("y", async () => { ${body} }) })`,
  "it.effect": `it.effect("x", () => Effect.promise(async () => { ${body} }))`,
  "it.effect, generator": `it.effect("x", () => Effect.gen(function* () { yield* Effect.promise(async () => { ${body} }) }))`,
  "it.effect.each": `it.effect.each([1])("x", () => Effect.promise(async () => { ${body} }))`,
  "it.effect.prop": `it.effect.prop("x", { n: Schema.Int }, () => Effect.promise(async () => { ${body} }))`,
  "it.live": `it.live("x", () => Effect.promise(async () => { ${body} }))`,
  "it.layer": `it.layer(L)("x", (it) => { it.effect("y", () => Effect.promise(async () => { ${body} })) })`,
})
const generator = (step: string) => `it.effect("x", () => Effect.gen(function* () { ${step} }))`

const SLEEP = "no-fixed-sleep"
const WEAK = "no-weak-only-assertions"
const RAW_HTML = "no-raw-html-controls"
const BARE_TOOLBAR = "no-bare-toolbar-text"
const NO_ENV = "no-env-outside-config"
const UI_MONO = "no-ui-mono"
const HAIRLINE = "no-hairline-divider"
const KEPT = "no-kept-translation"
const cases: { name: string; code: string; rule: string; caught: boolean; ext?: string }[] = []
const add = (rule: string, caught: boolean, what: string, codes: Record<string, string>, ext = "ts") => {
  for (const [form, code] of Object.entries(codes))
    cases.push({ name: `${rule} ${caught ? "catches" : "allows"} ${what}: ${form}`, code, rule, caught, ext })
}
add(SLEEP, true, "Bun.sleep", forms("await Bun.sleep(500)"))
add(SLEEP, true, "setTimeout", forms("await new Promise((r) => setTimeout(r, 500))"))
add(SLEEP, true, "elsewhere", {
  "top level": "await Bun.sleep(500)",
  beforeAll: "beforeAll(async () => { await Bun.sleep(500) })",
  afterAll: "afterAll(async () => { await Bun.sleep(500) })",
  "yield*": generator("yield* Effect.promise(() => Bun.sleep(500))"),
})
add(SLEEP, false, "a yield to the next task", {
  ...forms("await Bun.sleep(0)"),
  "yield*": generator("yield* Effect.promise(() => Bun.sleep(0))"),
})
add(SLEEP, false, "a poll", forms("while (!done()) await Bun.sleep(5)"))
add(SLEEP, false, "simulated work", {
  ...forms("await run(async () => { await Bun.sleep(5) })"),
  "in an Effect": `test("x", () => run(() => Effect.promise(async () => { await Bun.sleep(5) })))`,
})
add(WEAK, true, "only weak", {
  ...forms("assert.ok(value)"),
  "it.prop": `it.prop("x", { n: Schema.Int }, () => { assert.ok(value) })`,
})
add(WEAK, false, "one strong", {
  ...forms("assert.ok(value); assert.equal(value, 1)"),
  "it.prop": `it.prop("x", { n: Schema.Int }, ({ n }) => { assert.ok(n); assert.equal(n, n + 0) })`,
})
add(
  RAW_HTML,
  true,
  "raw HTML controls",
  {
    select: "export const A = () => <select />",
    dialog: "export const A = () => <dialog />",
    popover: 'export const A = () => <div popover="auto" />',
    checkbox: 'export const A = () => <input type="checkbox" />',
  },
  "tsx",
)
add(
  RAW_HTML,
  false,
  "other elements",
  {
    "text input": 'export const A = () => <input type="text" />',
    "custom Select": "export const A = () => <Select />",
  },
  "tsx",
)
add(
  UI_MONO,
  true,
  "mono / font-mono on UI chrome, inputs, and labels",
  {
    "span mono": 'export const A = () => <span class="tag mono">v1</span>',
    "input font-mono": 'export const A = () => <input class="field font-mono" placeholder="key" />',
    "array binding": 'export const A = () => <span class={["note", "mono"]}>x</span>',
    "object binding": "export const A = () => <span class={{ mono: true }}>x</span>",
  },
  "tsx",
)
add(
  UI_MONO,
  false,
  "semantic code elements and proportional UI",
  {
    code: 'export const A = () => <code class="font-mono">x</code>',
    pre: 'export const A = () => <pre class="mono">x</pre>',
    kbd: 'export const A = () => <kbd class="mono">⌘K</kbd>',
    "proportional input": 'export const A = () => <input class="field" placeholder="key" />',
  },
  "tsx",
)
add(
  HAIRLINE,
  true,
  "hairline or directional divider borders",
  {
    "border-t": 'export const A = () => <div class="border-t border-line" />',
    "border-b": 'export const A = () => <div class="border-b" />',
    "border-l-2": 'export const A = () => <div class="pl-3 border-l-2" />',
    "divide-y": 'export const A = () => <ul class="divide-y" />',
    "hairline var": 'export const A = () => <div class="border-b-[length:var(--hairline)]" />',
  },
  "tsx",
)
add(
  HAIRLINE,
  false,
  "tonal surfaces and border-0",
  {
    "tonal card": 'export const A = () => <div class="rounded-card bg-surface-2 p-4" />',
    "border-0": 'export const A = () => <input class="border-0 bg-alpha-1" />',
  },
  "tsx",
)
add(
  BARE_TOOLBAR,
  true,
  "bare ghost text button in header or beside .icon",
  {
    "in header": 'export const A = () => <header><button class="btn sm ghost">Duplicate</button></header>',
    "beside icon":
      'export const A = () => <div><button class="btn sm ghost">Duplicate</button><button class="icon sm"><Trash /></button></div>',
  },
  "tsx",
)
add(
  BARE_TOOLBAR,
  false,
  "icon buttons, icon+text ghost buttons, and modal footers",
  {
    "icon in header":
      'export const A = () => <header><button class="icon sm" aria-label="Copy"><Copy /></button></header>',
    "icon+text ghost beside icon":
      'export const A = () => <div><button class="btn sm ghost"><Plus /><span>Add all</span></button><button class="icon sm"><Close /></button></div>',
    "modal footer cancel":
      'export const A = () => <div class="modal-foot"><button class="btn sm ghost">Cancel</button><button class="btn sm primary">Save</button></div>',
  },
  "tsx",
)
add(KEPT, true, "a translated string kept", {
  signal: 'setError(t("a.b"))',
  updater: 'setError(() => t("a.b"))',
  "atom updater": 'registry.update(atom, s => ({ ...s, msg: t("a.b") }))',
  "signal initializer": 'createSignal(t("a.b"))',
  "atom initializer": 'Atom.make(t("a.b"))',
  local: 'const name = file || t("a.b"); setFile({ name })',
  "in a record": 'setNote({ text: ok ? t("a.b") : "" })',
  atom: 'registry.set(failure, { message: t("a.b") })',
  error: 'throw new Error(t("a.b"))',
  "an element's text": 'el.textContent = t("a.b")',
  "an element's attribute": 'el.setAttribute("aria-label", t("a.b"))',
})
add(KEPT, false, "words read where they are drawn, and moments", {
  words: 'setError(words(() => t("a.b")))',
  "words inside updater": 'setError(() => words(() => t("a.b")))',
  "derived signal": 'createSignal(() => t("a.b"))',
  "local toast": 'const msg = t("a.b"); notify.error(msg)',
  "shadowed local": 'const msg = t("a.b"); function set(msg) { setError(msg) }',
  key: 'setError("a.b")',
  toast: 'notify.error(t("a.b"))',
  "a toast in an updater's reach": 'setOpen(() => (notify.info(t("a.b")), true))',
})
add(NO_ENV, true, "env reads", {
  "process.env": "export const x = process.env.FOO",
  "Bun.env": "export const x = Bun.env.FOO",
})
add(NO_ENV, false, "config param", {
  param: "export const x = (env: Record<string, string>) => env.FOO",
})

let dir: string
let found: Set<string> // `<case> <rule>`
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tavern-oxlint-"))
  const config = {
    jsPlugins: [{ name: "tavern", specifier: resolve(import.meta.dirname, "../../tools/oxlint/tavern/index.ts") }],
    categories: { correctness: "off" },
    rules: {
      [`tavern/${SLEEP}`]: "error",
      [`tavern/${WEAK}`]: "error",
      [`tavern/${RAW_HTML}`]: "error",
      [`tavern/${BARE_TOOLBAR}`]: "error",
      [`tavern/${NO_ENV}`]: "error",
      [`tavern/${UI_MONO}`]: "error",
      [`tavern/${HAIRLINE}`]: "error",
      [`tavern/${KEPT}`]: "error",
    },
  }
  mkdirSync(join(dir, "cases"))
  writeFileSync(join(dir, "oxlint.json"), JSON.stringify(config))
  cases.forEach(({ code, ext }, i) =>
    writeFileSync(join(dir, "cases", `${i}.${ext ?? "ts"}`), (ext === "tsx" ? "" : head) + code + "\n"),
  )
  const ran = Bun.spawnSync(["vp", "lint", "-c", join(dir, "oxlint.json"), "--format", "json", join(dir, "cases")], {
    cwd: resolve(import.meta.dirname, "../.."),
  })
  const out = ran.stdout.toString()
  const { diagnostics } = JSON.parse(out.slice(out.indexOf("{"))) as {
    diagnostics: { code: string; filename: string }[]
  }
  found = new Set(diagnostics.map((d) => `${/(\d+)\.tsx?$/.exec(d.filename)?.[1]} ${d.code}`))
})
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
})

test.each(cases.map((c, i) => ({ ...c, i })))("$name", ({ i, rule, caught }) => {
  assert.equal(found.has(`${i} tavern(${rule})`), caught)
})
