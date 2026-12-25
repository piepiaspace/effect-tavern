// "Quote" over a passage selected in the reading column: it goes into the composer's tray as a text of its own. The
// selection is watched, never the pointer or the keys, so a passage picked with a finger's handles or Shift and the
// arrows gets the same key; the selection stays as it is until the passage is taken.
import { Popover, PopoverContent } from "@ui-sdk/solid/popover"
import { createSignal, onSettled } from "solid-js"
import { t } from "./i18n.ts"
import { QuoteMark } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { coarse } from "./viewport.ts"

/** Long enough that a drag across the column does not chase the key along. */
const REST_MS = 160

export const QuoteKey = (props: {
  /** The column a passage is quoted from. */
  within: string
  onQuote: (text: string) => void
}) => {
  // the passage outlives the key's closing, which still stands beside it on its way out
  const [passage, setPassage] = createSignal<{ readonly range: Range; readonly text: string } | null>(null)
  const [open, setOpen] = createSignal(false)
  onSettled(() => {
    const { within } = props
    let timer: ReturnType<typeof setTimeout> | undefined
    const look = () => {
      const selection = document.getSelection()
      const text = selection?.isCollapsed ? "" : (selection?.toString().trim() ?? "")
      const range = text && selection?.rangeCount ? selection.getRangeAt(0) : null
      const node = range?.commonAncestorContainer
      const el = node instanceof Element ? node : node?.parentElement
      const here = !!range && !!el?.closest(within) && !el.closest("textarea, input, button")
      if (here) setPassage({ range, text })
      setOpen(here)
    }
    const later = () => {
      clearTimeout(timer)
      if (document.getSelection()?.isCollapsed ?? true) look()
      else timer = setTimeout(look, REST_MS)
    }
    document.addEventListener("selectionchange", later)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("selectionchange", later)
    }
  })
  return (
    <Popover open={open()} onOpenChange={(on) => !on && setOpen(false)} modal={false}>
      <PopoverContent
        class="quote-pop"
        aria-label={t("composer.quote")}
        anchor={passage()?.range ?? null}
        // a phone's own selection menu stands over the passage
        side={coarse() ? "bottom" : "top"}
        sideOffset={coarse() ? 20 : 8}
        initialFocus="none"
        finalFocus="none"
      >
        <button
          type="button"
          class="btn sm ghost"
          onPointerDown={keepFocus}
          onClick={() => {
            const taken = passage()
            if (!taken) return
            setOpen(false)
            document.getSelection()?.removeAllRanges()
            props.onQuote(taken.text)
          }}
        >
          <QuoteMark aria-hidden="true" />
          {t("composer.quote")}
        </button>
      </PopoverContent>
    </Popover>
  )
}
