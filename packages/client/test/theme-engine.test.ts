import { afterEach, test } from "vite-plus/test"
import assert from "node:assert/strict"
import {
  type AppearancePrefs,
  BUILTIN_THEMES,
  DEFAULT_APPEARANCE,
  nearestPresetKey,
  PRESET_KEYS,
  resolveAppearance,
} from "@effect-tavern/runtime/src/theme.ts"
import { contrastRatio, parseColor } from "@ui-sdk/core/color"
import { registry } from "../src/atom.ts"
import { appearance, applyAppearance, compileAppearance, derivePolarity } from "../src/theme-engine.ts"
import { loadAppearance, updateAppearance } from "../src/theme-wire.ts"

const prefs = (p: Partial<AppearancePrefs>): AppearancePrefs => ({ ...DEFAULT_APPEARANCE, ...p })

test("every paper holds its inks at 4.5:1 or more on each of its surfaces, day and night", () => {
  const low: string[] = []
  for (const key of PRESET_KEYS)
    for (const mode of ["light", "dark"] as const) {
      const d = derivePolarity(BUILTIN_THEMES[key][mode], mode)
      for (const ink of ["ink", "ink2", "ink3"] as const)
        for (const surface of ["surface0", "surface1", "surface2", "surface3"] as const) {
          const ratio = contrastRatio(parseColor(d[ink])!, parseColor(d[surface])!)
          if (ratio < 4.5) low.push(`${key} ${mode} ${ink} on ${surface}: ${ratio.toFixed(2)}`)
        }
    }
  assert.deepEqual(low, [])
})

test("preferences resolve whole and in range", () => {
  assert.deepEqual(resolveAppearance({}), DEFAULT_APPEARANCE)
  assert.deepEqual(resolveAppearance({ preset: "slate", proseSize: 90, proseLeading: 0 }), {
    preset: "slate",
    fontProse: "sans",
    proseSize: 22,
    proseLeading: 1.4,
  })
  assert.equal(resolveAppearance({ proseLeading: 1.4 + 0.05 * 3 }).proseLeading, 1.55)
})

test("a paper's nearest built-in is itself, and a near one its neighbour", () => {
  for (const key of PRESET_KEYS)
    assert.equal(nearestPresetKey(BUILTIN_THEMES[key].light.paper, BUILTIN_THEMES[key].dark.paper), key)
  assert.equal(nearestPresetKey({ l: 0.93, c: 0.03, h: 80 }, { l: 0.22, c: 0.02, h: 60 }), "parchment")
  assert.equal(nearestPresetKey(), "default")
})

test("the sheet says only what differs from the tokens", () => {
  assert.equal(compileAppearance(DEFAULT_APPEARANCE), null)

  const paper = compileAppearance(prefs({ preset: "parchment" }))!
  assert.ok(paper.css.startsWith("@layer ui-sdk, tokens, components, utilities, card, user;\n@layer user {"))
  assert.match(paper.css, /--surface-1: light-dark\(#/)
  assert.match(paper.css, /@media \(prefers-contrast: more\)/)
  assert.doesNotMatch(paper.css, /prose/)
  assert.match(paper.themeColors!.light, /^#/)

  const type = compileAppearance(prefs({ fontProse: "serif", proseSize: 18, proseLeading: 1.85 }))!
  assert.match(type.css, /--font-prose: Georgia/)
  assert.match(type.css, /--text-prose: 1\.125rem;/)
  assert.match(type.css, /--leading-prose: 1\.85;/)
  assert.doesNotMatch(type.css, /--surface|--ink|--brand|prefers-contrast/)
  assert.equal(type.themeColors, null)
})

const page = globalThis as unknown as Record<string, unknown>
const saved = { document: page["document"], localStorage: page["localStorage"], fetch: page["fetch"] }
afterEach(() => {
  applyAppearance(DEFAULT_APPEARANCE)
  Object.assign(page, saved)
})
const KEY = "tavern-user-theme"
const standIn = () => {
  const stored = new Map<string, string>()
  const elements = new Map<string, { id: string; textContent: string; remove: () => void }>()
  const metas = { light: { content: "" }, dark: { content: "" } }
  const dataset: Record<string, string> = {}
  page["localStorage"] = {
    getItem: (k: string) => stored.get(k) ?? null,
    setItem: (k: string, v: string) => void stored.set(k, v),
    removeItem: (k: string) => void stored.delete(k),
  }
  page["document"] = {
    documentElement: { dataset },
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (q: string) => (q.includes("light") ? metas.light : metas.dark),
    createElement: () => {
      const node = { id: "", textContent: "", remove: () => void elements.delete(node.id) }
      return node
    },
    head: {
      appendChild: (node: { id: string; textContent: string; remove: () => void }) => elements.set(node.id, node),
    },
  }
  return { stored, elements, metas, dataset }
}

test("applied, the sheet, the bars and the first-paint cache go together, and the default clears all three", () => {
  const { stored, elements, metas, dataset } = standIn()
  applyAppearance(prefs({ preset: "slate", proseSize: 18 }))
  const cache = JSON.parse(stored.get(KEY)!)
  assert.equal(elements.get(KEY)!.textContent, cache.css)
  assert.deepEqual([metas.light.content, metas.dark.content], [cache.themeColors.light, cache.themeColors.dark])
  assert.equal(cache.prefs.preset, "slate")
  const rev = dataset["themeRev"]
  assert.ok(rev)

  applyAppearance(DEFAULT_APPEARANCE)
  assert.equal(elements.size + stored.size, 0)
  assert.deepEqual([metas.light.content, metas.dark.content], ["#fcfcfb", "#151515"])
  assert.notEqual(dataset["themeRev"], rev)
})

test("picks made while a write is on its way go out as one, and a refused pick goes back to what is stored", async () => {
  const sent: AppearancePrefs[] = []
  let refuse = false
  let stored: AppearancePrefs = DEFAULT_APPEARANCE
  page["fetch"] = async (_: string, init?: RequestInit) => {
    if (init?.method !== "PUT") return Response.json(stored)
    const next = JSON.parse(init.body as string) as AppearancePrefs
    sent.push(next)
    if (refuse) return Response.json({ message: "refused" }, { status: 500 })
    return Response.json((stored = next))
  }
  const first = updateAppearance({ preset: "sage" })
  void updateAppearance({ proseSize: 17 })
  const last = updateAppearance({ proseSize: 18 })
  assert.equal(registry.get(appearance).proseSize, 18)
  const loading = loadAppearance() // asked for mid-write: its answer is already old
  await Promise.all([first, last, loading])
  assert.deepEqual(sent, [prefs({ preset: "sage" }), prefs({ preset: "sage", proseSize: 18 })])
  assert.deepEqual(registry.get(appearance), stored)

  refuse = true
  await assert.rejects(updateAppearance({ preset: "midnight" }))
  assert.deepEqual(registry.get(appearance), stored)

  stored = prefs({ preset: "slate" })
  await loadAppearance()
  assert.equal(registry.get(appearance).preset, "slate")
})
