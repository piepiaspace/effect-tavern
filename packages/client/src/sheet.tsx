// A reading's sheet: a draggable sheet on a narrow canvas, a centered dialog on desktop, with its heading, its tools and
// a close key; the Record, the reader's play sheet, the dialogs and the manager open in it.
import { type JSX } from "@solidjs/web"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/solid/dialog"
import type { ComponentProps } from "solid-js"
import type { DialogHandle } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close } from "./icons.tsx"
import { coarse, openingFocus, wide } from "./viewport.ts"

/** A reading opens as a draggable sheet on a narrow canvas, a centered dialog on desktop. `fit`: as tall as its
 *  content, not the full-page panel (the reader's play sheet, play-sheet.tsx). */
export const Sheet = (props: {
  controller: DialogHandle
  fit?: boolean
  heading: JSX.Element
  tools?: JSX.Element
  children: JSX.Element
  footer?: JSX.Element
  /** A field the sheet opens on (a CSS selector): not on a touch screen (viewport.ts `openingFocus`). */
  focus?: string
  onOpenChange?: ComponentProps<typeof Dialog>["onOpenChange"]
}) => {
  return (
    <Dialog controller={props.controller} presentation={wide() ? "dialog" : "sheet"} onOpenChange={props.onOpenChange}>
      <DialogContent class={{ sheet: true, fit: !!props.fit }} initialFocus={openingFocus(props.focus, coarse())}>
        <header>
          <DialogTitle>{props.heading}</DialogTitle>
          {props.tools}
          <DialogClose class="icon" aria-label={t("common.close")}>
            <Close />
          </DialogClose>
        </header>
        {props.children}
        {props.footer}
      </DialogContent>
    </Dialog>
  )
}
