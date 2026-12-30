// The pictures and sounds an external tool's result left (#371), in a chat's turn and under a step in the inspector: a
// picture as a thumbnail that opens the lightbox, a sound as one line to play and seek.
import type { MediaAsset } from "@effect-tavern/runtime/src/generated-media.ts"
import { Button } from "@ui-sdk/solid/button"
import { Slider, SliderControl, SliderIndicator, SliderThumb, SliderTrack } from "@ui-sdk/solid/slider"
import { createMemo, createSignal, For, Show } from "solid-js"
import { playTime } from "./clock.ts"
import { type ExternalMedia as Media, externalMedia, externalToolName } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Pause, Play } from "./icons.tsx"
import { MediaFrame } from "./lightbox.tsx"

/** One sound as a line to play and seek, wherever a sound stands. */
export const AudioLine = (props: { src: string; label: string }) => {
  let el: HTMLAudioElement | undefined
  const [playing, setPlaying] = createSignal(false)
  const [at, setAt] = createSignal(0)
  const [length, setLength] = createSignal(0)
  const [failed, setFailed] = createSignal(false)
  // a stream with no length of its own reads as Infinity: it plays, and has nothing to seek along
  const measure = (audio: HTMLAudioElement) => setLength(Number.isFinite(audio.duration) ? audio.duration : 0)
  const toggle = () => {
    if (!el) return
    if (el.paused) void el.play().catch(() => {}) // a file that cannot play says so by its own `error`
    else el.pause()
  }
  return (
    <div class="flex items-center gap-2 w-full max-w-[26rem]" role="group" aria-label={props.label}>
      <audio
        ref={(audio) => (el = audio)}
        src={props.src}
        preload="metadata"
        onLoadedMetadata={(e) => measure(e.currentTarget)}
        onDurationChange={(e) => measure(e.currentTarget)}
        onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onError={() => setFailed(true)}
      />
      <Button
        class="icon sm"
        aria-label={`${t(playing() ? "externalMcp.pause" : "externalMcp.play")} · ${props.label}`}
        disabled={failed()}
        onClick={toggle}
      >
        <Show when={playing()} fallback={<Play aria-hidden="true" />}>
          <Pause aria-hidden="true" />
        </Show>
      </Button>
      <Show when={!failed()} fallback={<span class="text-footnote text-ink-3">{t("externalMcp.unplayable")}</span>}>
        <Slider
          class="flex-1 min-w-0"
          min={0}
          max={length() || 1}
          step={0.1}
          largeStep={5}
          value={Math.min(at(), length() || 1)}
          disabled={!length()}
          format={playTime}
          onValueChange={(value) => {
            const next = typeof value === "number" ? value : (value[0] ?? 0)
            setAt(next)
            if (el) el.currentTime = next
          }}
        >
          <SliderControl class="flex items-center h-control-sm" style={{ "touch-action": "pan-y" }}>
            <SliderTrack class="w-full h-1 rounded-pill bg-alpha-2">
              <SliderIndicator class="rounded-pill bg-ink-2" />
              <SliderThumb
                class="size-3 rounded-pill bg-ink"
                aria-label={`${t("externalMcp.seek")} · ${props.label}`}
              />
            </SliderTrack>
          </SliderControl>
        </Slider>
        <span class="shrink-0 text-caption text-ink-3 tabular-nums">
          {length() ? `${playTime(at())} / ${playTime(length())}` : playTime(at())}
        </span>
      </Show>
    </div>
  )
}

const same = (a: readonly Media[], b: readonly Media[]) =>
  a.length === b.length && a.every((m, i) => m.url === b[i].url)

/** `media` is what the call records it made; `output` whatever of the result is at hand: its value, or the head and tail
 *  of one stored apart. */
export const ExternalMedia = (props: {
  tool: string
  media: readonly MediaAsset[] | undefined
  output: readonly unknown[]
  /** The addresses still served, where some may not be. */
  kept?: ReadonlySet<string>
}) => {
  const media = createMemo(
    () => externalMedia(props.tool, props.media, ...props.output).filter((m) => props.kept?.has(m.url) ?? true),
    { equals: same },
  )
  const images = () => media().filter((m) => m.kind === "image")
  const sounds = () => media().filter((m) => m.kind === "audio")
  const label = (url: string) => {
    const name = externalToolName(props.tool) ?? props.tool
    return media().length > 1 ? `${name} · ${media().findIndex((m) => m.url === url) + 1}` : name
  }
  return (
    <>
      <Show when={images().length}>
        <div class="flex flex-wrap gap-2">
          <For each={images()} keyed={(m) => m.url}>
            {(m) => (
              <MediaFrame
                class="w-60 max-w-full"
                src={m().url}
                label={label(m().url)}
                fallbackText={t("common.loadFailed")}
                lightbox
                lazy
              />
            )}
          </For>
        </div>
      </Show>
      <For each={sounds()} keyed={(m) => m.url}>
        {(m) => <AudioLine src={m().url} label={label(m().url)} />}
      </For>
    </>
  )
}
