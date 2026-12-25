// A text that rides with a line, drawn where the line is: in the box's tray (it can go back into the box, or away) and on
// the bubble it was sent with. A press opens the whole of it, in the reading face, over the page.
import type { TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Close, Insert, QuoteMark, TextFile } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { isQuote, titleOf } from "./text-attachments.ts"
import { Tip } from "./tooltip.tsx"

const TextCard = (props: { item: TextAttachment; expand?: () => void; remove?: () => void }) => {
  const title = () => titleOf(props.item)
  return (
    <div class={{ "text-card": true, quote: isQuote(props.item) }}>
      <Popover>
        <PopoverTrigger class="face" aria-label={t("composer.showText", { title: title() })} onPointerDown={keepFocus}>
          <Show when={isQuote(props.item)} fallback={<TextFile aria-hidden="true" />}>
            <QuoteMark aria-hidden="true" />
          </Show>
          <span class="title">{title()}</span>
          <span class="count">{t("common.chars", { n: props.item.text.length.toLocaleString() })}</span>
        </PopoverTrigger>
        <PopoverContent
          class="text-preview"
          aria-label={title()}
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
        >
          <div class="scroller" data-selectable>
            {props.item.text}
          </div>
        </PopoverContent>
      </Popover>
      <Show when={props.expand}>
        {(expand) => (
          <Tip
            class="icon sm"
            label={t("composer.expand")}
            aria-label={t("composer.expandNamed", { title: title() })}
            onPointerDown={keepFocus}
            onClick={() => expand()()}
          >
            <Insert />
          </Tip>
        )}
      </Show>
      <Show when={props.remove}>
        {(remove) => (
          <Tip
            class="icon sm"
            label={t("composer.remove")}
            aria-label={t("composer.removeNamed", { title: title() })}
            onPointerDown={keepFocus}
            onClick={() => remove()()}
          >
            <Close />
          </Tip>
        )}
      </Show>
    </div>
  )
}

/** `expand` and `remove` in the tray; neither on a sent line, whose texts are only read. */
export const TextCards = (props: {
  of: readonly TextAttachment[]
  expand?: (item: TextAttachment) => void
  remove?: (item: TextAttachment) => void
}) => (
  <div class="text-cards">
    <For each={props.of} keyed={(a) => a.name}>
      {(item) => (
        <TextCard
          item={item()}
          expand={props.expand && (() => props.expand?.(item()))}
          remove={props.remove && (() => props.remove?.(item()))}
        />
      )}
    </For>
  </div>
)
