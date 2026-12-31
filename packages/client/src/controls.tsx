import { Drawer as SdkDrawer, DrawerBackdrop, DrawerContent, type DrawerContentProps } from "@ui-sdk/solid/drawer"
// The settings page's shared pieces (settings.tsx, providers.tsx and its parts): the controls the prototype draws (a
// menu instead of <select>, a switch, a letter avatar, a name edited in place), the shells (a side drawer over the
// detail card, a modal, the one delete confirm), and the small pure helpers the sections share. No state of a section
// lives here.
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Dynamic, type JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogTitle,
  createConfirm,
} from "@ui-sdk/solid/alert-dialog"
import { createDialogController, Dialog, DialogClose, DialogContent, DialogTitle } from "@ui-sdk/solid/dialog"
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/solid/segmented-control"
import { Checkbox, CheckboxIndicator } from "@ui-sdk/solid/checkbox"
import { Switch as Toggle, SwitchThumb } from "@ui-sdk/solid/switch"
import {
  NumberInput,
  NumberInputControl,
  NumberInputDecrement,
  NumberInputGroup,
  NumberInputIncrement,
} from "@ui-sdk/solid/number-input"
import { copyText } from "./host.ts"
import type { Option } from "./menu.tsx"
import { Back, Check, Close, Minus, Plus } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { wide } from "./viewport.ts"

export const FORMAT: Record<Format, string> = {
  "openai-compatible": "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
}
/** Commit any focused field before acting: iOS WebKit taps a button without blurring the active input. */
export const blurField = () => {
  const field = document.activeElement
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) field.blur()
}
export { newId } from "./id.ts"
export { Avatar } from "./avatar.tsx"
export { Field, InlineSearch, Manuscript, Name, SearchField, SecretInput, TextArea, TextInput } from "./fields.tsx"
export { Menu, ToolMark, WrapMark, type Option } from "./menu.tsx"
/** A key onto the clipboard (host.ts `copyText`, marked as a secret for clipboard managers), then `flash` for a
 *  moment, and only when it got there: a page with no clipboard to write to (plain http off localhost, a phone on
 *  the LAN) or one refused it never says "copied". */
export const copyKey = async (value: string | Promise<string>, flash: (on: boolean) => void) => {
  const v = await value
  if (!v || !(await copyText(v, { concealed: true }))) return
  flash(true)
  setTimeout(() => flash(false), 1200)
}

// ───────── Controls ─────────
export const Segment = <T extends string>(props: {
  value: T
  options: readonly Option<T>[]
  onPick: (v: T) => void
  /** Allow explicitly requesting an inherited value even when it is already selected. */
  reselect?: boolean
  label: string
  small?: boolean
  full?: boolean
}) => (
  <SegmentedControl
    class={{ "seg-pill": true, sm: !!props.small, full: !!props.full }}
    aria-label={props.label}
    value={props.value}
    onValueChange={(v) => v !== null && props.onPick(v)}
  >
    <SegmentedControlIndicator class="seg-pill-ind" />
    <For each={props.options} keyed={(o) => o.value}>
      {(o) => (
        <SegmentedControlItem
          value={o().value}
          onClick={() => {
            if (props.reselect && props.value === o().value) props.onPick(o().value)
          }}
          class={{ "seg-pill-item": true, glyph: !!o().icon }}
          data-dot={o().dot ? "" : undefined}
          data-tip={!o().disabled ? o().tip : undefined}
          disabled={o().disabled}
        >
          <Show when={o().icon} fallback={o().label}>
            {(icon) => (
              <>
                <Dynamic component={icon()} aria-hidden="true" />
                <span class="sr-only">{o().label}</span>
              </>
            )}
          </Show>
        </SegmentedControlItem>
      )}
    </For>
  </SegmentedControl>
)
export const Switch = (props: { on: boolean; label: string; onFlip: () => void; disabled?: boolean }) => (
  <Toggle
    class="switch"
    checked={props.on}
    disabled={props.disabled}
    aria-label={props.label}
    onCheckedChange={() => props.onFlip()}
  >
    <SwitchThumb class="thumb" />
  </Toggle>
)
/** A box ticked beside its words, which name it: one of a set taken or left (a Switch turns a setting on or off). */
export const Tick = (props: {
  label?: string
  on: boolean
  onFlip: () => void
  /** Kept as it is and out of reach. */
  disabled?: boolean
  class?: string
  children: JSX.Element
}) => (
  <label class={props.class}>
    <Checkbox
      class="checkbox"
      aria-label={props.label}
      checked={props.on}
      disabled={props.disabled}
      onCheckedChange={() => props.onFlip()}
    >
      <CheckboxIndicator class="mark">
        <Check aria-hidden="true" />
      </CheckboxIndicator>
    </Checkbox>
    {props.children}
  </label>
)
/** A number with − and + on either side; the field shows no native spinner. Empty input is not a value. */
export const Stepper = (props: {
  value: number
  label: string
  onChange: (n: number) => void
  min?: number
  max?: number
  step?: number
}) => (
  <NumberInput
    class="stepper"
    aria-label={props.label}
    value={props.value}
    min={props.min}
    max={props.max}
    step={props.step}
    onValueChange={(v) => v !== null && props.onChange(v)}
  >
    <NumberInputGroup class="stepper-group">
      <NumberInputDecrement class="icon sm" aria-label={`${props.label} −`}>
        <Minus aria-hidden="true" />
      </NumberInputDecrement>
      <NumberInputControl class="stepper-input tabular-nums" aria-label={props.label} enterkeyhint="done" />
      <NumberInputIncrement class="icon sm" aria-label={`${props.label} +`}>
        <Plus aria-hidden="true" />
      </NumberInputIncrement>
    </NumberInputGroup>
  </NumberInput>
)
/** The phone's way from a detail back to its list (hidden on desktop, where both show). */
export const ToList = (props: { label?: string | undefined; onBack: () => void }) => (
  <button
    type="button"
    class="icon back-pane"
    aria-label={props.label ?? t("controls.backToList")}
    onClick={() => props.onBack()}
  >
    <Back />
  </button>
)

/** A section's list/detail wiring from the page: which record is picked, and the phone's pane moves. */
export interface Pane {
  picked: string | undefined
  onPick: (id: string) => void
  onBack: () => void
  /** What the way back is called where it does not lead to the list. */
  readonly backLabel?: string | undefined
  /** False while the phone stands on the list: the detail is off screen and need not mount. */
  readonly detailShown?: boolean | undefined
}

// ───────── Shells ─────────
/** A modal drawer built on `@ui-sdk/solid/drawer`, with shared focus containment, backdrop dismissal, and motion. */
export const Drawer = (props: {
  open: boolean
  label: string
  onClose: () => void
  side?: "left" | "right"
  class?: string
  backdropClass?: string
  id?: string
  style?: JSX.CSSProperties
  initialFocus?: DrawerContentProps["initialFocus"]
  finalFocus?: DrawerContentProps["finalFocus"]
  keepMounted?: boolean
  children: JSX.Element
}) => (
  <SdkDrawer
    side={props.side ?? "right"}
    modal={true}
    physics={{ response: 0.22, dampingRatio: 1 }}
    open={props.open}
    onOpenChange={(open) => !open && props.onClose()}
  >
    <DrawerBackdrop class={props.backdropClass ?? "drawer-scrim"} />
    <DrawerContent
      id={props.id}
      class={props.class ?? "side-drawer"}
      style={props.style}
      aria-label={props.label}
      initialFocus={props.initialFocus}
      finalFocus={props.finalFocus}
      keepMounted={props.keepMounted}
    >
      {props.children}
    </DrawerContent>
  </SdkDrawer>
)
/** Opens a dialog component from its parent: the dialog hands its open function up through `opener`, in a block of its
 *  own (`onSettled(() => { props.opener(open) })`). A parent's `(f) => (open = f)` gives the function back, whatever
 *  this type says, and `onSettled` would run it as a cleanup. */
export type Opener<A> = (open: (a: A) => void) => void
/** What an opener keeps of a dialog, in place of its element: `open()` and `close()`. The owner makes one and passes
 *  it to the shell (`Modal`, readings.tsx `Sheet`) as `controller`. */
export const dialogHandle = () => createDialogController()
export type DialogHandle = ReturnType<typeof dialogHandle>
/** A modal: the head with its close, then the caller's body and foot, drawn only while it is open. On a narrow canvas it
 *  is a sheet, dragged down to close, unless it is `full`. Scrim click and Escape close it too; `onClose` runs once it
 *  has left. */
export const Modal = (props: {
  title: string
  /** what the head shows in the title's place (the text's own title, written there); `title` still names the dialog */
  heading?: JSX.Element
  class?: string
  narrow?: boolean
  /** the whole screen on a phone, a tall sheet beside it: a text read and written at length */
  full?: boolean
  /** optional header control placed before the close button (e.g. an enable Switch) */
  extra?: JSX.Element
  controller: DialogHandle
  onClose?: () => void
  children: JSX.Element
}) => (
  <Dialog
    controller={props.controller}
    presentation={props.full || wide() ? "dialog" : "sheet"}
    onOpenChangeComplete={(open) => !open && props.onClose?.()}
  >
    <DialogContent
      class={{
        modal: true,
        narrow: !!props.narrow,
        full: !!props.full,
        ...(props.class ? { [props.class]: true } : {}),
      }}
      initialFocus={props.heading ? "content" : undefined}
    >
      <div class="modal-head">
        <Show
          when={props.heading}
          fallback={<DialogTitle render={(part) => <h3 {...part} />}>{props.title}</DialogTitle>}
        >
          <DialogTitle class="sr-only">{props.title}</DialogTitle>
          {props.heading}
        </Show>
        {props.extra}
        <DialogClose class="icon sm" aria-label={t("common.close")}>
          <Close />
        </DialogClose>
      </div>
      {props.children}
    </DialogContent>
  </Dialog>
)
/** A dialog's foot: at its start what removes or resets, at its end the way out and then what the dialog is for
 *  (`children`). `held` while a write is on its way: the dialog waits for it. */
export const DialogFoot = (props: {
  start?: JSX.Element
  held?: boolean
  onCancel: () => void
  children: JSX.Element
}) => (
  <div class="modal-foot">
    <div class="modal-foot-start">{props.start}</div>
    <button type="button" class="btn ghost" disabled={props.held} onClick={() => props.onCancel()}>
      {t("common.cancel")}
    </button>
    {props.children}
  </div>
)
/** A small centred dialog on the confirm's surface: the question, which names it, then the caller's fields and
 *  buttons. Scrim click and Escape close it. */
export const Prompt = (props: { controller: DialogHandle; title: JSX.Element; children: JSX.Element }) => (
  <Dialog controller={props.controller}>
    <DialogContent class="confirm">
      <DialogTitle render={(part) => <p {...part} />}>{props.title}</DialogTitle>
      {props.children}
    </DialogContent>
  </Dialog>
)

// The one confirm on the page: `ask` opens it with the question and what its action then does. The action is Delete
// unless the caller names another word for it (a card replaced, cards.tsx). Escape and Cancel keep the record; a press
// outside leaves the question open (an alert dialog wants an answer).
type Confirmation = { text: string; action: Key; tone: "primary" | "danger" }
const confirm = createConfirm<Confirmation>()
export const ask = (
  text: string,
  run: () => void,
  action: Key = "common.delete",
  tone: Confirmation["tone"] = "danger",
) => void confirm({ text, action, tone }).then((yes) => yes && run())
export const Confirm = () => (
  <AlertDialog controller={confirm.controller}>
    <AlertDialogContent<Confirmation> class="confirm">
      {(state) => (
        <>
          <AlertDialogTitle render={(part) => <p {...part} />}>{state.payload?.text}</AlertDialogTitle>
          <div class="row">
            <AlertDialogClose class="btn">{t("common.cancel")}</AlertDialogClose>
            <AlertDialogClose
              class={{ btn: true, primary: true, danger: state.payload?.tone === "danger" }}
              value="confirm"
              data-agent-confirm={state.payload?.text}
            >
              {t(state.payload?.action ?? "common.delete")}
            </AlertDialogClose>
          </div>
        </>
      )}
    </AlertDialogContent>
  </AlertDialog>
)
