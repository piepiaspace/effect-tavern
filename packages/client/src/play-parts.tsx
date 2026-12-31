// What the play sheet is laid out with (play-sheet.tsx): a part that folds under its own head, a choice beside or under
// its name, and the rail a palette group is picked on.
import type { PaletteTag } from "@effect-tavern/runtime/src/layer.ts"
import type { JSX } from "@solidjs/web"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Caret } from "./icons.tsx"
import { paletteLabel } from "./pack.ts"
import { choose, play as playAtom } from "./play-choices.ts"

type Part = "narrator" | "palette" | "names" | "outputs"
/** The parts put away, for as long as the app is open: the sheet comes back as it was left. */
const [folded, setFolded] = createSignal<readonly Part[]>([])

/** A part under its head, which folds it where it stands; folded, the head says in a line what is under it. */
export const Fold = (props: { part: Part; title: string; summary: string; class?: string; children: JSX.Element }) => {
  const away = () => folded().includes(props.part)
  return (
    <section aria-label={props.title}>
      <Collapsible
        open={!away()}
        onOpenChange={(open) =>
          setFolded((now) => (open ? now.filter((part) => part !== props.part) : [...now, props.part]))
        }
      >
        <h4 class="m-0">
          <CollapsibleTrigger class="play-fold-head">
            <span class="flex-none font-semibold text-ink-2">{props.title}</span>
            <span class="play-fold-summary flex-1 min-w-0 truncate text-end text-ink-3">
              <Show when={away()}>{props.summary}</Show>
            </span>
            <Caret class="play-fold-caret" aria-hidden="true" />
          </CollapsibleTrigger>
        </h4>
        <CollapsiblePanel class="play-fold-panel">
          <div class={["flex flex-col pt-1 pb-3", props.class ?? "gap-2"]}>{props.children}</div>
        </CollapsiblePanel>
      </Collapsible>
    </section>
  )
}
/** Several picks said in one line. */
export const listed = (names: readonly string[]) => names.join(" · ")

/** A choice: what it is, and the control it is made with, beside it or, as wide as the sheet, `under` it. */
export const Line = (props: { label: string; under?: boolean; children: JSX.Element }) => (
  <div
    class={{
      "play-line grid": true,
      "gap-1": !!props.under,
      "grid-cols-[5.5rem_minmax(0,1fr)] items-center gap-x-3 min-h-control": !props.under,
    }}
  >
    <span class="min-w-0 truncate text-footnote text-ink-2">{props.label}</span>
    <div class="flex items-center gap-1 min-w-0">{props.children}</div>
  </div>
)

type PaletteEntry = { readonly id: string; readonly title?: string }
export const entryTitle = (entry: PaletteEntry) => entry.title || t("prompts.untitled")

/** One group of the pack's palette: one of its prompts, or none. A pick the pack has since lost is told, and lights
 *  nothing. */
export const PaletteRail = (props: { tag: PaletteTag; entries: readonly PaletteEntry[] }) => {
  const play = read(playAtom)
  const active = () => play()?.choices.palette[props.tag] ?? null
  const lost = () => active() !== null && !props.entries.some((e) => e.id === active())
  // four are two pairs: abreast where every name fits, else one under the other, and never three over one
  const pairs = createMemo(() =>
    props.entries.length === 4 ? [props.entries.slice(0, 2), props.entries.slice(2)] : [props.entries],
  )
  return (
    <Line label={paletteLabel(props.tag)} under>
      <ToggleGroup
        class="sw-rail"
        aria-label={paletteLabel(props.tag)}
        value={lost() || active() === null ? [] : [active()!]}
        onValueChange={(next) => void choose({ palette: { [props.tag]: next[0] ?? null } })}
      >
        <For each={pairs()} keyed={(pair) => pair[0].id}>
          {(pair, at) => (
            <div class="sw-rail-row">
              <For each={pair()} keyed={(e) => e.id}>
                {(entry, i) => (
                  <Toggle
                    class="sw-rail-item mount"
                    value={entry().id}
                    aria-label={listed([paletteLabel(props.tag), String(at() * 2 + i() + 1), entryTitle(entry())])}
                  >
                    <span class="min-w-0 truncate">{entryTitle(entry())}</span>
                  </Toggle>
                )}
              </For>
            </div>
          )}
        </For>
      </ToggleGroup>
      <Show when={lost()}>
        <span class="tag warn">{t("settings.removed")}</span>
      </Show>
    </Line>
  )
}
