// A text that rides with a line, drawn where the line is: in the box's tray (it can go back into the box, or away) and on
// the bubble it was sent with. A press opens the whole of it, in the reading face, over the page.
import type { ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import { attachmentBytes, type TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createMemo, For, Show } from "solid-js"
import { AsyncView } from "./async-view.tsx"
import type { LoadText } from "./attachment-wire.ts"
import { formatBytes } from "./bytes.ts"
import { t } from "./i18n.ts"
import { Close, Insert, QuoteMark, TextFile } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { isQuote, titleOf } from "./text-attachments.ts"
import { Tip } from "./tooltip.tsx"

const Stored = (props: { hash: ObjectId; load: LoadText }) => {
  const text = createMemo(() => props.load(props.hash))
  return <>{text()}</>
}
/** The whole of a text: as the line holds it, or read by its hash. */
export const TextBody = (props: { item: TextAttachment; load: LoadText }) => (
  <Show when={props.item.text === undefined && props.item.hash} fallback={props.item.text}>
    {(hash) => (
      <AsyncView>
        <Stored hash={hash()} load={props.load} />
      </AsyncView>
    )}
  </Show>
)

const TextCard = (props: { item: TextAttachment; load: LoadText; expand?: () => void; remove?: () => void }) => {
  const title = () => titleOf(props.item)
  return (
    <div class={{ "text-card": true, quote: isQuote(props.item) }}>
      <Popover>
        <PopoverTrigger class="face" aria-label={t("composer.showText", { title: title() })} onPointerDown={keepFocus}>
          <Show when={isQuote(props.item)} fallback={<TextFile aria-hidden="true" />}>
            <QuoteMark aria-hidden="true" />
          </Show>
          <span class="title">{title()}</span>
          <span class="count">{formatBytes(attachmentBytes(props.item))}</span>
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
            <TextBody item={props.item} load={props.load} />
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
  load: LoadText
  expand?: (item: TextAttachment) => void
  remove?: (item: TextAttachment) => void
}) => (
  <div class="text-cards">
    <For each={props.of} keyed={(a) => `${a.name}/${a.hash ?? ""}`}>
      {(item) => (
        <TextCard
          item={item()}
          load={props.load}
          expand={props.expand && (() => props.expand?.(item()))}
          remove={props.remove && (() => props.remove?.(item()))}
        />
      )}
    </For>
  </div>
)
