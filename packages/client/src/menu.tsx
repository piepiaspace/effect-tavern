// The menu every pick in the settings and the play sheet is made with, and the marks its rows carry.
import type { JSX } from "@solidjs/web"
import { createMemo, createSignal, For, Show } from "solid-js"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/solid/segmented-control"
import {
  createSelectController,
  Select,
  SelectContent,
  SelectItem,
  SelectList,
  SelectTrigger,
} from "@ui-sdk/solid/select"
import { ToolbarButton } from "@ui-sdk/solid/toolbar"
import { Avatar } from "./avatar.tsx"
import { Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Caret, Tool, Wrapped } from "./icons.tsx"
import { OptionName, optionWords } from "./keep-tail.tsx"

export type MenuController<T extends string = string> = ReturnType<typeof createSelectController<T>>

export interface Option<T extends string> {
  value: T
  label: string
  detail?: string // beside a label another row shares
  icon?: (p: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
  tip?: string
  disabled?: boolean
  glyph?: string // a model id: its family glyph leads the row
  wrap?: boolean // a template that wraps (#220): its mark follows the name
  dot?: boolean
  provider?: { id: string; name: string } // whose model it is: what the menu's rail sorts by
}
/** The mark of a template that wraps its story context into the delivery tool (#220 tool wrap), wherever a template
 *  is named: derived from the template's own fields (`hatWraps`) or a recorded call's `wrapped`, so nothing hides it.
 *  It carries its words only as its accessible name; the explanation lives once, in the template editor. */
export const WrapMark = () => (
  <span class="wrap-mark" role="img" aria-label={t("settings.wrapMark")}>
    <Wrapped aria-hidden="true" />
  </span>
)
/** The mark of a template that delivers prose through tool calling without wrapping; paired with `WrapMark` in the
 *  template list so delivery mode stays a compact icon rather than a wide text tag. */
export const ToolMark = () => (
  <span class="tool-mark" role="img" aria-label={t("settings.hatDeliverTool")}>
    <Tool aria-hidden="true" />
  </span>
)
/** A select without <select>, on @ui-sdk/solid/select: a trigger and its list, the pick lit (no check column), a bottom sheet on a
 *  small touch screen. With nothing to pick, or `disabled` (a turn in flight holds the reader's play sheet), the
 *  trigger is disabled and still names the pick it holds (a stale one too).
 *  Models of two providers or more get a rail of them beside the list: one provider's models at a time, first the
 *  pick's (else `home`), under the rows that are no model ("follow the main model"). Left and right step between the two. */
export const Menu = <T extends string>(props: {
  value: T | undefined
  options: readonly Option<T>[]
  onPick: (v: T) => void
  onOpenChange?: (open: boolean) => void
  onOpenChangeComplete?: (open: boolean) => void
  controller?: MenuController<T>
  placeholder?: string
  // what the trigger shows when the value is set but not among the options (a dangling pick); its reason is a warn tag
  // after the label, which truncates first
  stale?: Option<T> & { reason?: "removed" | "disabled" }
  label?: string
  small?: boolean
  fit?: boolean
  pill?: boolean
  toolbar?: boolean
  side?: "top" | "bottom"
  triggerClass?: JSX.ClassValue
  triggerText?: string
  triggerGlyph?: string
  fallbackIcon?: JSX.Element
  tip?: string
  disabled?: boolean
  /** The provider the rail opens on while the pick is no row of its own: followed (the main model's), or gone. */
  home?: string
}) => {
  const live = () => props.options.find((o) => o.value === props.value)
  const current = () => live() ?? props.stale
  const reason = () => (live() ? undefined : props.stale?.reason)
  const glyph = () => props.triggerGlyph ?? current()?.glyph
  const rail = createMemo(
    () => {
      const by = new Map(props.options.flatMap((o) => (o.provider ? [[o.provider.id, o.provider] as const] : [])))
      return by.size > 1 ? [...by.values()] : []
    },
    { equals: (a, b) => a.length === b.length && a.every((p, i) => p.id === b[i].id && p.name === b[i].name) },
  )
  const [looked, setLooked] = createSignal<string>()
  const at = () =>
    [looked(), live()?.provider?.id, props.home].find((id) => id && rail().some((p) => p.id === id)) ?? rail()[0]?.id
  const under = (id: string | undefined) => props.options.filter((o) => !o.provider || o.provider.id === id)
  const rows = () =>
    rail().length === 0
      ? props.options
      : under(at()).map((o) => (o.detail === o.provider?.name ? { ...o, detail: undefined } : o))
  // as tall as its longest provider, so the list keeps its size from one to the next
  const tallest = () => Math.max(rail().length, ...rail().map((p) => under(p.id).length))
  // heard before the rail's own arrows, which would take left and right for up and down
  const cross = (box: HTMLElement) =>
    box.addEventListener(
      "keydown",
      (e) => {
        const back = e.key === "ArrowRight" && !!box.querySelector(".menu-rail:focus-within")
        const lit = back ? box.querySelector<HTMLElement>(".rows [data-highlighted]") : null
        const to =
          lit ??
          (back
            ? box.querySelector<HTMLElement>('.rows [role="option"]')
            : e.key === "ArrowLeft"
              ? box.querySelector<HTMLElement>('.menu-rail [aria-checked="true"]')
              : null)
        if (!to) return
        e.preventDefault()
        e.stopPropagation()
        to.focus()
        // another provider's rows came with none highlighted, and focus alone does not light one for Enter
        if (back && !lit)
          to.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }))
      },
      true,
    )
  const pillBody = () => (
    <>
      <Show when={glyph()} fallback={props.fallbackIcon}>
        {(g) => <Family id={g()} />}
      </Show>
      <span class="words">{props.triggerText ?? current()?.label ?? props.placeholder ?? ""}</span>
      <Caret aria-hidden="true" class="caret" />
    </>
  )
  return (
    <Select
      controller={props.controller}
      value={props.value ?? null}
      items={[...rows()]}
      onValueChange={(v) => v !== null && props.onPick(v)}
      onOpenChange={(open) => {
        if (open) setLooked(undefined)
        props.onOpenChange?.(open)
      }}
      onOpenChangeComplete={(open) => props.onOpenChangeComplete?.(open)}
      disabled={!!props.disabled || props.options.length === 0}
      presentation="auto"
    >
      <Show
        when={props.pill}
        fallback={
          <SelectTrigger class={{ select: true, sm: !!props.small }} aria-label={props.label} data-tip={props.tip}>
            <span class="select-face">
              <Show when={current()?.glyph}>{(g) => <Family id={g()} />}</Show>
              <OptionName class="label" text={current()?.label ?? props.placeholder ?? ""} detail={current()?.detail} />
              <Show when={current()?.wrap}>
                <WrapMark />
              </Show>
              <Show when={reason()}>
                {(r) => (
                  <span class="tag warn">{r() === "removed" ? t("settings.removed") : t("settings.disabled")}</span>
                )}
              </Show>
              <Caret class="caret" />
            </span>
          </SelectTrigger>
        }
      >
        <Show
          when={props.toolbar}
          fallback={
            <SelectTrigger class={["tool-face", props.triggerClass]} aria-label={props.label} data-tip={props.tip}>
              {pillBody()}
            </SelectTrigger>
          }
        >
          <ToolbarButton
            class={["tool-face", props.triggerClass]}
            aria-label={props.label}
            data-tip={props.tip}
            render={(part) => <SelectTrigger {...part} />}
          >
            {pillBody()}
          </ToolbarButton>
        </Show>
      </Show>
      <SelectContent
        ref={cross}
        class={{ "popup-list": true, framed: true, fit: !!props.fit, railed: rail().length > 0 }}
        style={{ "--rows": tallest() }}
        side={props.side ?? "bottom"}
        sideOffset={props.pill ? 8 : 4}
        align="start"
        collisionPadding={8}
      >
        <Show when={rail().length > 0}>
          <SegmentedControl
            class="menu-rail scroller"
            orientation="vertical"
            aria-label={t("providers.providers")}
            value={at()}
            onValueChange={(v) => v !== null && setLooked(v)}
          >
            <For each={rail()} keyed={(p) => p.id}>
              {(p) => (
                <SegmentedControlItem value={p().id} class="p-row" onClick={(e) => e.currentTarget.focus()}>
                  <Avatar name={p().name} />
                  <span class="p-name truncate">{p().name}</span>
                </SegmentedControlItem>
              )}
            </For>
          </SegmentedControl>
        </Show>
        <SelectList class="rows scroller">
          <For each={rows()} keyed={(o) => o.value}>
            {(o) => (
              <SelectItem value={o().value} disabled={o().disabled} class="item" aria-label={optionWords(o())}>
                <span class="name">
                  <Show when={o().glyph}>{(g) => <Family id={g()} />}</Show>
                  <OptionName class="text" text={o().label} detail={o().detail} />
                  <Show when={o().wrap}>
                    <WrapMark />
                  </Show>
                </span>
              </SelectItem>
            )}
          </For>
        </SelectList>
      </SelectContent>
    </Select>
  )
}
