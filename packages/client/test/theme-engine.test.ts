import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { BUILTIN_THEMES, parseThemeImport } from "@effect-tavern/runtime/src/theme.ts"
import { contrastRatio, parseColor } from "@ui-sdk/core/color"
import { applyUserTheme, compileUserTheme, derivePolarity, parseSeedColor } from "../src/theme-engine.ts"

test("derivePolarity enforces >= 4.5:1 contrast floor on --ink-3 across all built-in presets", () => {
  for (const preset of BUILTIN_THEMES) {
    for (const mode of ["light", "dark"] as const) {
      const d = derivePolarity(preset.config[mode], mode)
      const paper = parseColor(d.surface1)!
      const ink3 = parseColor(d.ink3)!
      assert.ok(
        contrastRatio(ink3, paper) >= 4.5,
        `${preset.id} (${mode}) ink3 ${d.ink3} on ${d.surface1} dropped below 4.5:1`,
      )
    }
  }
})

test("compileUserTheme emits @layer user with light-dark() and preserves prefers-contrast: more", () => {
  const compiled = compileUserTheme({
    ...BUILTIN_THEMES[1].config,
    typography: { fontProse: "serif", proseSize: 18, proseLeading: 1.85 },
  })
  assert.ok(compiled.css.startsWith("@layer ui-sdk, tokens, components, utilities, card, user;\n@layer user {"))
  assert.match(compiled.css, /--surface-1: light-dark\(/)
  assert.match(compiled.css, /--brand: light-dark\(/)
  assert.match(compiled.css, /--text-prose: 1\.1250rem;/)
  assert.match(compiled.css, /--leading-prose: 1\.85;/)
  assert.match(compiled.css, /@media \(prefers-contrast: more\)/)
  assert.ok(compiled.themeColors.light.startsWith("#"))
  assert.ok(compiled.themeColors.dark.startsWith("#"))
})

test("parseSeedColor clamps paper/ink into safe physical travel bounds", () => {
  const paper = parseSeedColor("#ff00ff", "light", "paper")
  assert.ok(paper)
  assert.ok(paper.l >= 0.84 && paper.l <= 0.995)
  assert.ok(paper.c <= 0.075)

  const imported = parseThemeImport(JSON.stringify({ name: "My Theme", config: BUILTIN_THEMES[2].config }))
  assert.equal(imported?.name, "My Theme")
  assert.ok(imported?.config.light.paper.l)
})

test("applyUserTheme injects <style id=tavern-user-theme>, bumps data-theme-rev, and cleans up on null", () => {
  const prevDoc = globalThis.document
  const prevStorage = globalThis.localStorage
  const stored = new Map<string, string>()
  const elements = new Map<string, { id: string; textContent: string; remove: () => void }>()
  const dataset: Record<string, string> = {}
  ;(globalThis as unknown as Record<string, unknown>)["localStorage"] = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  }
  ;(globalThis as unknown as Record<string, unknown>)["document"] = {
    documentElement: { dataset },
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: () => null,
    createElement: () => {
      const node = { id: "", textContent: "", remove: () => void elements.delete(node.id) }
      return node
    },
    head: {
      appendChild: (node: { id: string; textContent: string; remove: () => void }) => void elements.set(node.id, node),
    },
  }
  try {
    applyUserTheme(BUILTIN_THEMES[1].config, { persist: true })
    const tag = elements.get("tavern-user-theme")
    assert.ok(tag && tag.textContent.includes("@layer user"))
    const rev1 = dataset["themeRev"]
    assert.ok(rev1)
    assert.ok(stored.get("tavern-user-theme"))

    applyUserTheme(null, { persist: true })
    assert.equal(elements.get("tavern-user-theme"), undefined)
    assert.equal(stored.get("tavern-user-theme"), undefined)
    assert.notEqual(dataset["themeRev"], rev1)
  } finally {
    ;(globalThis as unknown as Record<string, unknown>)["document"] = prevDoc
    ;(globalThis as unknown as Record<string, unknown>)["localStorage"] = prevStorage
  }
})
