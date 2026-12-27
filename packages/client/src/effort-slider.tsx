// The thinking effort on one rail: five bounded levels and unset, which leaves the rail neutral. A model's settings
// (models.tsx) and an agent role's (agent-runs.tsx) share it. A pick is one interaction, a drag written once where it
// ends; the thumb stays there until the write it asked for has settled.
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@ui-sdk/solid/slider"
import { createSignal, For, Show } from "solid-js"
import { EFFORTS } from "./effort.ts"
import { t } from "./i18n.ts"

export const EffortSlider = (props: {
  value: Effort | undefined
  unsetLabel: string
  onPick: (v: Effort | undefined) => Promise<unknown> | void
}) => {
  const [held, setHeld] = createSignal<{ readonly value: Effort | undefined; readonly sent: boolean } | null>(null)
  const shown = () => {
    const on = held()
    return on ? on.value : props.value
  }
  const pick = (value: Effort | undefined) => {
    const asked = { value, sent: true }
    setHeld(asked)
    void Promise.resolve(props.onPick(value)).finally(() => setHeld((on) => (on === asked ? null : on)))
  }
  const at = (v: number | readonly number[]) => EFFORTS[typeof v === "number" ? v : (v[0] ?? 0)]?.[0]
  const index = () => {
    const i = EFFORTS.findIndex(([v]) => v === shown())
    return i < 0 ? undefined : i
  }
  const max = EFFORTS.length - 1
  return (
    <div class="field-group">
      <div class="flex items-center justify-between gap-2 min-h-6">
        <span class="text-footnote font-semibold">{t("models.effort")}</span>
        <Show when={shown() !== undefined} fallback={<span class="text-caption text-ink-3">{props.unsetLabel}</span>}>
          <button type="button" class="effort-reset" onClick={() => pick(undefined)}>
            {t("models.effortReset")}
          </button>
        </Show>
      </div>
      <Slider
        class="effort-slider flex flex-col gap-1"
        data-unset={index() === undefined ? "" : undefined}
        min={0}
        max={max}
        step={1}
        largeStep={1}
        value={index() ?? 0}
        format={(n) => (index() === undefined ? t("common.default") : t(EFFORTS[n]?.[1] ?? "models.effortOff"))}
        onValueChange={(v) => setHeld(at(v) === props.value ? null : { value: at(v), sent: false })}
        onValueCommit={(v) => pick(at(v))}
      >
        <SliderControl
          class="effort-control flex items-center h-6 px-2 cursor-default"
          style={{ "touch-action": "pan-y" }}
          onClick={(e) => {
            // unset, the thumb rests on the first level: a press that leaves it there changes nothing for the slider
            if (props.value !== undefined || held()?.sent) return
            const rect = e.currentTarget.getBoundingClientRect()
            const pct = rect.width > 0 ? Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) : 0
            pick(EFFORTS[Math.round(pct * max)]?.[0])
          }}
        >
          <SliderTrack class="w-full h-1 rounded-pill bg-alpha-2">
            <SliderIndicator class="effort-fill rounded-pill bg-ink" />
            <For each={EFFORTS} keyed={false}>
              {(_, i) => (
                <span
                  class="effort-dot absolute top-1/2 size-2 rounded-pill -translate-1/2 pointer-events-none"
                  data-passed={index() !== undefined && i <= index()! ? "" : undefined}
                  style={{ left: `${(i / max) * 100}%` }}
                  aria-hidden="true"
                />
              )}
            </For>
            <SliderThumb class="effort-thumb size-4 rounded-pill bg-ink" aria-label={t("models.effort")} />
          </SliderTrack>
        </SliderControl>
        <div class="relative h-5 mx-2">
          <For each={EFFORTS} keyed={false}>
            {(e, i) => (
              <button
                type="button"
                class="effort-tick absolute top-0 p-0 text-caption whitespace-nowrap"
                data-active={i === index() ? "" : undefined}
                style={{ left: `${(i / max) * 100}%` }}
                onClick={() => pick(e()[0])}
              >
                {t(e()[1])}
              </button>
            )}
          </For>
        </div>
      </Slider>
    </div>
  )
}
