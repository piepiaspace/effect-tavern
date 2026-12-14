// Settings -> 外观 (#183): dual-polarity token theme studio with SHUTTER-02 optical color picker, curated presets,
// saved SQLite themes, JSON import/export, live prose specimen, and reading typography controls.
import type { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import {
  BUILTIN_THEMES,
  cloneThemeConfig,
  parseThemeImport,
  resolveTypography,
  type OklchSeed,
  type ProseFont,
  type Theme,
  type ThemeConfig,
  type ThemeMode,
  type ThemeRole,
} from "@effect-tavern/runtime/src/theme.ts"
import { Input } from "@ui-sdk/solid/input"
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@ui-sdk/solid/slider"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { newId, Segment } from "./controls.tsx"
import { Export, Import, Plus, Restore, Trash } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { ShutterPicker } from "./shutter-picker.tsx"
import { theme as activeSide } from "./theme.ts"
import {
  applyUserTheme,
  derivePolarity,
  parseSeedColor,
  PROSE_FONT_STACK,
  seedContrast,
  seedToHex,
  themes,
} from "./theme-engine.ts"
import { deleteTheme, putTheme } from "./theme-wire.ts"
import { notify } from "./toast.ts"
import { saveFile } from "./wire.ts"

const PRESET_LABEL: Record<(typeof BUILTIN_THEMES)[number]["key"], Key> = {
  default: "appearance.presetDefault",
  parchment: "appearance.presetParchment",
  slate: "appearance.presetSlate",
  sage: "appearance.presetSage",
  midnight: "appearance.presetMidnight",
}

const CUSTOM_ID = "custom" as ThemeId

const seedsNear = (a: OklchSeed, b: OklchSeed) =>
  Math.abs(a.l - b.l) < 0.005 && Math.abs(a.c - b.c) < 0.005 && Math.abs(((a.h - b.h + 540) % 360) - 180) < 1

const presetMatchesConfig = (preset: ThemeConfig, cur: ThemeConfig) =>
  (["light", "dark"] as const).every((m) =>
    (["paper", "ink", "brand"] as const).every((r) => seedsNear(preset[m][r], cur[m][r])),
  )

export const Appearance = () => {
  const savedList = read(themes)
  const activeSaved = createMemo(() => savedList().find((item) => item.default) ?? null)

  const [modeOverride, setModeOverride] = createSignal<ThemeMode | null>(null)
  const [role, setRole] = createSignal<ThemeRole>("brand")
  const [draftOverride, setDraftOverride] = createSignal<ThemeConfig | null>(null)
  const [selectedOverride, setSelectedOverride] = createSignal<string | null>(null)
  const [hexDraft, setHexDraft] = createSignal("")
  const [hexEditing, setHexEditing] = createSignal(false)

  let fileInput: HTMLInputElement | undefined

  const mode = () => modeOverride() ?? activeSide()
  const draft = createMemo(() => draftOverride() ?? activeSaved()?.config ?? BUILTIN_THEMES[0].config)
  const selectedId = () => selectedOverride() ?? activeSaved()?.id ?? BUILTIN_THEMES[0].id

  const polarity = createMemo(() => draft()[mode()])
  const seed = createMemo(() => polarity()[role()])
  const typo = createMemo(() => resolveTypography(draft().typography), {
    equals: (a, b) => a.fontProse === b.fontProse && a.proseSize === b.proseSize && a.proseLeading === b.proseLeading,
  })
  const hex = createMemo(() => seedToHex(seed()))
  const contrast = createMemo(() => seedContrast(polarity().paper, polarity().ink))
  const derived = createMemo(() => derivePolarity(polarity(), mode()))

  const persistDraft = (next: ThemeConfig, id = selectedId()) => {
    const existing = savedList().find((x) => x.id === id)
    const targetId = existing ? existing.id : CUSTOM_ID
    const targetName = existing ? existing.name : t("appearance.customTheme")
    setSelectedOverride(targetId)
    applyUserTheme(next, { persist: true })
    void putTheme(targetId, { name: targetName, config: next, default: true }).catch(() =>
      notify.error(t("common.saveFailed")),
    )
  }

  const updateSeed = (nextSeed: OklchSeed, commit: boolean) => {
    const m = mode()
    const r = role()
    const cur = draft()
    const next: ThemeConfig = { ...cur, [m]: { ...cur[m], [r]: nextSeed } }
    setDraftOverride(next)
    applyUserTheme(next, { persist: commit })
    if (commit) persistDraft(next)
  }

  const updateTypo = (patch: Partial<ReturnType<typeof resolveTypography>>, commit: boolean) => {
    const next: ThemeConfig = { ...draft(), typography: { ...typo(), ...patch } }
    setDraftOverride(next)
    applyUserTheme(next, { persist: commit })
    if (commit) persistDraft(next)
  }

  const pickBuiltin = (preset: (typeof BUILTIN_THEMES)[number]) => {
    const next = cloneThemeConfig({ ...preset.config, typography: typo() })
    setDraftOverride(next)
    if (
      preset.id === "_default" &&
      typo().fontProse === "sans" &&
      typo().proseSize === 16 &&
      typo().proseLeading === 1.75
    ) {
      setSelectedOverride(preset.id)
      applyUserTheme(null, { persist: true })
      const cur = activeSaved()
      if (cur)
        void putTheme(cur.id, { name: cur.name, config: cur.config, default: false }).catch(() =>
          notify.error(t("common.saveFailed")),
        )
      return
    }
    persistDraft(next, CUSTOM_ID)
  }

  const pickSaved = (item: Theme) => {
    setSelectedOverride(item.id)
    setDraftOverride(cloneThemeConfig(item.config))
    applyUserTheme(item.config, { persist: true })
    void putTheme(item.id, { name: item.name, config: item.config, default: true }).catch(() =>
      notify.error(t("common.saveFailed")),
    )
  }

  const saveAsNew = () => {
    const id = newId("theme") as unknown as ThemeId
    const n = savedList().length + 1
    const name = t("appearance.savedName", { n: String(n) })
    const next = cloneThemeConfig(draft())
    setSelectedOverride(id)
    setDraftOverride(next)
    applyUserTheme(next, { persist: true })
    void putTheme(id, { name, config: next, default: true }).catch(() => notify.error(t("common.saveFailed")))
  }

  const removeSelected = () => {
    const cur = savedList().find((x) => x.id === selectedId())
    if (!cur) return
    void deleteTheme(cur.id)
      .then(() => {
        setSelectedOverride(BUILTIN_THEMES[0].id)
        setDraftOverride(cloneThemeConfig(BUILTIN_THEMES[0].config))
      })
      .catch(() => notify.error(t("common.deleteFailed")))
  }

  const resetAll = () => {
    setDraftOverride(cloneThemeConfig(BUILTIN_THEMES[0].config))
    setSelectedOverride(BUILTIN_THEMES[0].id)
    applyUserTheme(null, { persist: true })
    const cur = activeSaved()
    if (cur)
      void putTheme(cur.id, { name: cur.name, config: cur.config, default: false }).catch(() =>
        notify.error(t("common.saveFailed")),
      )
  }

  const commitHex = () => {
    setHexEditing(false)
    const parsed = parseSeedColor(hexDraft(), mode(), role())
    if (parsed) updateSeed(parsed, true)
  }

  const exportJson = () => {
    const cur = savedList().find((x) => x.id === selectedId())
    const name = cur?.name ?? t("appearance.customTheme")
    const body = JSON.stringify({ name, config: draft() }, null, 2)
    void saveFile(new Blob([body], { type: "application/json" }), `${name}.theme.json`).catch(() =>
      notify.error(t("workshop.exportFailed")),
    )
  }

  const importJson = async (file: File | undefined) => {
    if (!file) return
    const parsed = parseThemeImport(await file.text())
    if (!parsed) {
      notify.error(t("appearance.invalidFile"))
      return
    }
    const id = newId("theme") as unknown as ThemeId
    const name = parsed.name ?? file.name.replace(/\.theme\.json$|\.json$/i, "")
    setSelectedOverride(id)
    setDraftOverride(cloneThemeConfig(parsed.config))
    applyUserTheme(parsed.config, { persist: true })
    void putTheme(id, { name, config: parsed.config, default: true }).catch(() => notify.error(t("common.saveFailed")))
  }

  const grade = () =>
    contrast() >= 7 ? "AAA" : contrast() >= 4.5 ? "AA" : contrast() >= 3 ? "AA+" : t("appearance.contrastLow")
  const level = () => (contrast() >= 4.5 ? "ok" : contrast() >= 3 ? "warn" : "fail")
  const specimenStyle = () => {
    const d = derived()
    const ty = typo()
    return {
      "--surface-1": d.surface1,
      "--ink": d.ink,
      "--ink-2": d.ink2,
      "--ink-3": d.ink3,
      "--brand": d.brand,
      "--alpha-1": `color-mix(in oklab, ${d.ink} 6%, transparent)`,
      "--line": `color-mix(in oklab, ${d.ink} 12%, transparent)`,
      "--font-prose": PROSE_FONT_STACK[ty.fontProse],
      "--text-prose": `${(ty.proseSize / 16).toFixed(4)}rem`,
      "--leading-prose": String(ty.proseLeading),
    } as Record<string, string>
  }

  return (
    <section class="detail-card" aria-label={t("settings.appearance")}>
      <header class="detail-header appearance-header">
        <div class="appearance-header-lead">
          <h2>{t("settings.appearance")}</h2>
          <div class="appearance-saved">
            <For each={savedList()}>
              {(item) => (
                <Toggle
                  class="appearance-chip"
                  pressed={selectedId() === item.id}
                  onPressedChange={() => pickSaved(item)}
                >
                  <span class="dot" style={{ background: seedToHex(item.config[mode()].brand) }} />
                  <span>{item.name}</span>
                </Toggle>
              )}
            </For>
            <button type="button" class="btn sm ghost" onClick={saveAsNew}>
              <Plus aria-hidden="true" />
              <span>{t("appearance.saveTheme")}</span>
            </button>
            <Show when={savedList().some((x) => x.id === selectedId())}>
              <button type="button" class="icon" aria-label={t("appearance.deleteTheme")} onClick={removeSelected}>
                <Trash aria-hidden="true" />
              </button>
            </Show>
          </div>
        </div>
        <div class="appearance-header-acts">
          <button type="button" class="icon" aria-label={t("appearance.import")} onClick={() => fileInput?.click()}>
            <Import aria-hidden="true" />
          </button>
          <button type="button" class="icon" aria-label={t("appearance.export")} onClick={exportJson}>
            <Export aria-hidden="true" />
          </button>
          <button type="button" class="icon" aria-label={t("appearance.reset")} onClick={resetAll}>
            <Restore aria-hidden="true" />
          </button>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(e) => {
              const f = e.currentTarget.files?.[0]
              e.currentTarget.value = ""
              void importJson(f)
            }}
          />
        </div>
      </header>

      <div class="detail-scroll scroller appearance-scroll">
        <div class="appearance-grid">
          <div class="appearance-instrument">
            <div class="appearance-dial-bar">
              <ToggleGroup<ThemeRole>
                class="appearance-roles"
                aria-label={t("appearance.seeds")}
                value={[role()]}
                onValueChange={(v) => v[0] && setRole(v[0])}
              >
                <For each={["paper", "ink", "brand"] as const}>
                  {(r) => (
                    <Toggle value={r} class="appearance-role">
                      <span class="appearance-role-dot" style={{ background: seedToHex(polarity()[r]) }} />
                      <span>{t(`appearance.role.${r}` as Key)}</span>
                    </Toggle>
                  )}
                </For>
              </ToggleGroup>
              <Segment<ThemeMode>
                label={t("appearance.polarity")}
                value={mode()}
                options={[
                  { value: "light", label: t("general.themeLight") },
                  { value: "dark", label: t("general.themeDark") },
                ]}
                onPick={setModeOverride}
              />
            </div>

            <ShutterPicker
              seed={seed()}
              mode={mode()}
              role={role()}
              onChange={(next) => updateSeed(next, false)}
              onCommit={(next) => updateSeed(next, true)}
            />

            <div class="appearance-telemetry" aria-live="polite">
              <span>{`${Math.round(((seed().h % 360) + 360) % 360)}°`}</span>
              <span class="sep">·</span>
              <span>{`L${Math.round(seed().l * 100)} C${seed().c.toFixed(2)}`}</span>
              <span class="sep">·</span>
              <span class="appearance-contrast" data-level={level()}>
                <span class="dot" aria-hidden="true" />
                <span>{`${contrast().toFixed(1)}:1 ${grade()}`}</span>
              </span>
            </div>

            <div class="appearance-strip">
              <div class="appearance-hex">
                <span class="appearance-hex-chip" style={{ background: hex() }} />
                <Input
                  type="text"
                  class="appearance-hex-input"
                  aria-label={t("appearance.colorInput")}
                  spellcheck="false"
                  value={hexEditing() ? hexDraft() : hex()}
                  onFocus={() => {
                    setHexDraft(hex())
                    setHexEditing(true)
                  }}
                  onValueChange={setHexDraft}
                  onBlur={commitHex}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      commitHex()
                      e.currentTarget.blur()
                    } else if (e.key === "Escape") {
                      setHexEditing(false)
                      e.currentTarget.blur()
                    }
                  }}
                />
              </div>

              <div class="appearance-presets" role="group" aria-label={t("appearance.presets")}>
                <For each={BUILTIN_THEMES}>
                  {(preset) => (
                    <Toggle
                      class="appearance-preset"
                      pressed={presetMatchesConfig(preset.config, draft())}
                      aria-label={t(PRESET_LABEL[preset.key])}
                      title={t(PRESET_LABEL[preset.key])}
                      onPressedChange={() => pickBuiltin(preset)}
                    >
                      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                        <clipPath id={`preset-clip-${preset.key}`}>
                          <circle cx="12" cy="12" r="10.5" />
                        </clipPath>
                        <g clip-path={`url(#preset-clip-${preset.key})`}>
                          <rect x="0" y="0" width="12" height="24" fill={seedToHex(preset.config[mode()].paper)} />
                          <rect x="12" y="0" width="12" height="12" fill={seedToHex(preset.config[mode()].ink)} />
                          <rect x="12" y="12" width="12" height="12" fill={seedToHex(preset.config[mode()].brand)} />
                        </g>
                        <circle
                          cx="12"
                          cy="12"
                          r="10.5"
                          fill="none"
                          stroke="color-mix(in oklab, var(--ink) 28%, transparent)"
                          stroke-width="1.25"
                        />
                      </svg>
                    </Toggle>
                  )}
                </For>
              </div>
            </div>
          </div>

          <div class="appearance-right">
            <article class="appearance-specimen" style={specimenStyle()} aria-label={t("appearance.preview")}>
              <div class="sp-head">
                <div class="sp-ratio">
                  {contrast().toFixed(1)}
                  <small>:1</small>
                </div>
                <div class="sp-meta">
                  <span class="sp-seal" />
                  <span>{`${grade()} · ${t("appearance.contrast")}`}</span>
                </div>
              </div>
              <div class="sp-prose">
                <p>{t("appearance.sampleZh")}</p>
                <p>
                  {t("appearance.sampleEnLead")} <span class="accent">{t("appearance.sampleEnAccent")}</span>.
                </p>
              </div>
              <div class="sp-said">{t("appearance.sampleSaid")}</div>
            </article>

            <div class="appearance-typo">
              <div class="typo-row">
                <span class="typo-label">{t("appearance.fontProse")}</span>
                <Segment<ProseFont>
                  label={t("appearance.fontProse")}
                  value={typo().fontProse}
                  options={[
                    { value: "sans", label: t("appearance.fontSans") },
                    { value: "serif", label: t("appearance.fontSerif") },
                  ]}
                  onPick={(fontProse) => updateTypo({ fontProse }, true)}
                />
              </div>

              <div class="typo-row">
                <span class="typo-label">{t("appearance.proseSize")}</span>
                <Slider
                  class="typo-slider"
                  aria-label={t("appearance.proseSize")}
                  min={14}
                  max={22}
                  step={1}
                  value={typo().proseSize}
                  onValueChange={(v) => updateTypo({ proseSize: v }, false)}
                  onValueCommit={(v) => updateTypo({ proseSize: v }, true)}
                >
                  <SliderControl class="typo-slider-ctrl">
                    <SliderTrack class="typo-slider-track">
                      <SliderIndicator class="typo-slider-fill" />
                    </SliderTrack>
                    <SliderThumb class="typo-slider-thumb" />
                  </SliderControl>
                </Slider>
                <span class="typo-val">{`${typo().proseSize}px`}</span>
              </div>

              <div class="typo-row">
                <span class="typo-label">{t("appearance.proseLeading")}</span>
                <Slider
                  class="typo-slider"
                  aria-label={t("appearance.proseLeading")}
                  min={1.4}
                  max={2.2}
                  step={0.05}
                  value={typo().proseLeading}
                  onValueChange={(v) => updateTypo({ proseLeading: Math.round(v * 100) / 100 }, false)}
                  onValueCommit={(v) => updateTypo({ proseLeading: Math.round(v * 100) / 100 }, true)}
                >
                  <SliderControl class="typo-slider-ctrl">
                    <SliderTrack class="typo-slider-track">
                      <SliderIndicator class="typo-slider-fill" />
                    </SliderTrack>
                    <SliderThumb class="typo-slider-thumb" />
                  </SliderControl>
                </Slider>
                <span class="typo-val">{typo().proseLeading.toFixed(2)}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
