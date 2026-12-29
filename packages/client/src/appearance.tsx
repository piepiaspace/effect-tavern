// Settings -> 外观: a specimen as its day and night pages, over the five papers it can be printed on, the device's mode
// and the reading typography. The specimen is set in the picks themselves, so it is the whole preview; its two cards take
// the height the page has left and hold still, and longer prose runs under their foot.
import {
  type AppearancePrefs,
  BUILTIN_THEMES,
  PRESET_KEYS,
  type PresetKey,
  PROSE_LEADING,
  PROSE_SIZE,
  type ProseFont,
} from "@effect-tavern/runtime/src/theme.ts"
import { Radio, RadioGroup } from "@ui-sdk/solid/radio"
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@ui-sdk/solid/slider"
import { createMemo, For } from "solid-js"
import { read } from "./bridge.ts"
import { Segment } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import { type Appearance as Mode, choose as chooseMode, pick as modePick } from "./theme.ts"
import { appearance, derivePolarity, type DerivedPolarity, PROSE_FONT_STACK, proseRem } from "./theme-engine.ts"
import { updateAppearance } from "./theme-wire.ts"
import { notify } from "./toast.ts"

const PAPER_NAME: Record<PresetKey, Key> = {
  default: "appearance.presetDefault",
  parchment: "appearance.presetParchment",
  slate: "appearance.presetSlate",
  sage: "appearance.presetSage",
  midnight: "appearance.presetMidnight",
}
const sides = (preset: PresetKey) => ({
  day: derivePolarity(BUILTIN_THEMES[preset].light, "light"),
  night: derivePolarity(BUILTIN_THEMES[preset].dark, "dark"),
})
const set = (patch: Partial<AppearancePrefs>) =>
  void updateAppearance(patch).catch(() => notify.error(t("common.saveFailed"), "appearance"))

/** One page of the specimen, in its own side's colors whichever side the page is on. */
const Page = (props: { caption: string; colors: DerivedPolarity; prefs: AppearancePrefs }) => (
  <div
    class="appearance-card"
    style={{
      background: props.colors.surface1,
      color: props.colors.ink,
      "font-family": PROSE_FONT_STACK[props.prefs.fontProse],
      "font-size": proseRem(props.prefs.proseSize),
      "line-height": String(props.prefs.proseLeading),
    }}
  >
    <span class="appearance-caption" style={{ color: props.colors.ink3 }}>
      {props.caption}
    </span>
    <div class="appearance-prose">
      <p>{t("appearance.sampleZh")}</p>
      <p>
        {t("appearance.sampleEnLead")}{" "}
        <span style={{ color: props.colors.brand }}>{t("appearance.sampleEnAccent")}</span>.
      </p>
      <p style={{ color: props.colors.ink2 }}>{t("appearance.sampleSaid")}</p>
      <p>{t("appearance.sampleZhMore")}</p>
      <p>{t("appearance.sampleEnMore")}</p>
      <p>{t("appearance.sampleZhLast")}</p>
      <p>{t("appearance.sampleEnLast")}</p>
    </div>
  </div>
)

const Paper = (props: { preset: PresetKey }) => {
  const colors = createMemo(() => sides(props.preset))
  return (
    <Radio class="appearance-paper" value={props.preset}>
      <span class="appearance-chip" aria-hidden="true">
        <span class="appearance-sheet night" style={{ background: colors().night.surface1 }} />
        <span class="appearance-sheet day" style={{ background: colors().day.surface1 }}>
          <span class="appearance-seal" style={{ background: colors().day.brand }} />
        </span>
      </span>
      <span class="appearance-name">{t(PAPER_NAME[props.preset])}</span>
    </Radio>
  )
}

const Measure = (props: {
  label: string
  range: { readonly min: number; readonly max: number; readonly step: number }
  value: number
  text: (v: number) => string
  onPick: (v: number) => void
}) => (
  <div class="general-pref-row">
    <div class="general-pref-line">
      <span class="text-body font-medium text-ink">{props.label}</span>
      <div class="appearance-measure">
        <Slider
          class="appearance-slider"
          min={props.range.min}
          max={props.range.max}
          step={props.range.step}
          value={props.value}
          format={props.text}
          onValueChange={props.onPick}
        >
          <SliderControl class="appearance-slider-control">
            <SliderTrack class="appearance-slider-track">
              <SliderIndicator class="appearance-slider-fill" />
              <SliderThumb class="appearance-slider-thumb" aria-label={props.label} />
            </SliderTrack>
          </SliderControl>
        </Slider>
        <span class="appearance-value">{props.text(props.value)}</span>
      </div>
    </div>
  </div>
)

export const Appearance = () => {
  const prefs = read(appearance)
  const preset = createMemo(() => prefs().preset)
  const colors = createMemo(() => sides(preset()))
  return (
    <section class="detail-card" aria-label={t("settings.appearance")}>
      <header class="detail-header">
        <h2>{t("settings.appearance")}</h2>
      </header>
      <div class="detail-scroll scroller appearance-scroll">
        <div class="appearance-stage">
          <figure class="appearance-specimen" aria-label={t("appearance.preview")}>
            <Page caption={t("appearance.day")} colors={colors().day} prefs={prefs()} />
            <Page caption={t("appearance.night")} colors={colors().night} prefs={prefs()} />
          </figure>
          <div class="appearance-console">
            <RadioGroup<PresetKey>
              class="appearance-swatches"
              aria-label={t("appearance.paper")}
              value={preset()}
              onValueChange={(v) => v !== null && set({ preset: v })}
            >
              <For each={PRESET_KEYS}>{(key) => <Paper preset={key} />}</For>
            </RadioGroup>
            <div class="general-group">
              <div class="general-pref-row">
                <div class="general-pref-line">
                  <span class="text-body font-medium text-ink">{t("appearance.mode")}</span>
                  <Segment<Mode>
                    label={t("appearance.mode")}
                    value={modePick()}
                    options={[
                      { value: "system", label: t("appearance.modeSystem") },
                      { value: "light", label: t("appearance.modeLight") },
                      { value: "dark", label: t("appearance.modeDark") },
                    ]}
                    onPick={chooseMode}
                  />
                </div>
              </div>
              <div class="general-pref-row">
                <div class="general-pref-line">
                  <span class="text-body font-medium text-ink">{t("appearance.fontProse")}</span>
                  <Segment<ProseFont>
                    label={t("appearance.fontProse")}
                    value={prefs().fontProse}
                    options={[
                      { value: "sans", label: t("appearance.fontSans") },
                      { value: "serif", label: t("appearance.fontSerif") },
                    ]}
                    onPick={(fontProse) => set({ fontProse })}
                  />
                </div>
              </div>
              <Measure
                label={t("appearance.proseSize")}
                range={PROSE_SIZE}
                value={prefs().proseSize}
                text={(v) => `${v}px`}
                onPick={(proseSize) => set({ proseSize })}
              />
              <Measure
                label={t("appearance.proseLeading")}
                range={PROSE_LEADING}
                value={prefs().proseLeading}
                text={(v) => v.toFixed(2)}
                onPick={(proseLeading) => set({ proseLeading })}
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  )
}
