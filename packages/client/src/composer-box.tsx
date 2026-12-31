// The composer's box, one for the story, the free chat and Home (#369), in three layers. The tray on top is not there until
// something is in it: the turn being revised, the line waiting for its turn, the texts and the names that go with the line,
// and what a surface adds. The line itself has the whole width under it, one native textarea. The foot is a toolbar of
// the surface's own keys, with Send, or Stop while a run goes on; it stands whether or not the hand is in the box, so
// taking the focus moves nothing. `compact` (the story's) has no foot: one key, the line and Send share its last row.
import type { TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { JSX } from "@solidjs/web"
import { type createFileInputController, FileInput, FileInputDropzone } from "@ui-sdk/solid/file-input"
import { type TextEditorAdapter, textFieldAdapter } from "@ui-sdk/solid/trigger-menu"
import { Toolbar } from "@ui-sdk/solid/toolbar"
import { type Accessor, createSignal, flush, omit, onSettled, Show, untrack } from "solid-js"
import type { LoadText } from "./attachment-wire.ts"
import { autosize } from "./autosize.ts"
import { composerTexts } from "./composer-texts.ts"
import { t } from "./i18n.ts"
import { Close, Edit, Send, Stop, Waiting } from "./icons.tsx"
import { imeController, keepFocus } from "./ime.ts"
import { isForeign, refusalOf, room, TEXT_FILES } from "./text-attachments.ts"
import { TextCards } from "./text-cards.tsx"
import { Tip } from "./tooltip.tsx"
import { pickerAccept } from "./viewport.ts"

/** The turn whose line is in the box: its name, the way to it, and the way out. */
export interface Revising {
  readonly turn: string
  readonly locate: () => void
  readonly cancel: () => void
}
/** The line waiting for the turn in flight: what it says, and what can be done with it meanwhile. */
export interface NextLine {
  readonly words: string
  readonly parked: boolean
  /** Sends it now; with a run going on, lets it go once that is over. */
  readonly send: () => void
  readonly takeBack: () => void
  readonly drop: () => void
}

const StripKey = (props: { label: string; onClick: () => void; children: JSX.Element }) => (
  <Tip class="icon sm" label={props.label} onPointerDown={keepFocus} onClick={() => props.onClick()}>
    {props.children}
  </Tip>
)

/** A row of the tray (reader.css): one that is always mounted opens and closes by `closed`, out of reach while it is. */
export const TrayItem = (props: Omit<JSX.HTMLAttributes<HTMLDivElement>, "inert"> & { closed?: boolean }) => {
  const rest = omit(props, "class", "closed", "children")
  return (
    <div {...rest} class={["tray-item", { closed: !!props.closed }, props.class]} inert={!!props.closed}>
      <div class="tray-clip">{props.children}</div>
    </div>
  )
}

/** A layer that leaves the page under it in use: a menu, a popover or a toast, never a dialog or its backdrop. */
const PASSING = '[popover]:not([aria-modal="true"], [data-slot$="backdrop"])'
/** Nothing that takes the page over covers the box. Several are mounted at once (the story's under a page, a drawer's
 *  while it is closed), and a dialog may stand over whichever is in front. */
const inFront = (el: Element): boolean => {
  const { left, top, width, height } = el.getBoundingClientRect()
  const first = document.elementsFromPoint(left + width / 2, top + height / 2).find((at) => {
    const layer = at.closest("[popover]")
    return !layer?.matches(PASSING) || layer.contains(el)
  })
  return !!first && el.contains(first)
}

export const ComposerBox = (props: {
  class?: JSX.ClassValue
  text: string
  onText: (text: string) => void
  texts: readonly TextAttachment[]
  onTexts: (texts: readonly TextAttachment[]) => void
  label: string
  placeholder: string
  disabled?: boolean
  /** What is in the box may be sent now, or may wait for the run going on. */
  ready: boolean
  /** A run is going on: Stop stands at the end. */
  busy: boolean
  /** While `busy`: there is a line in the box and room for it to wait. */
  waits: boolean
  /** Sends; false when nothing went. */
  submit: () => boolean
  stop: () => void
  /** The last line sent, back in the empty box; false when the box is not empty or nothing was sent. */
  recall: () => boolean
  files: ReturnType<typeof createFileInputController>
  revising?: Revising
  next?: NextLine
  /** The tray's own rows, over the texts. */
  tray?: JSX.Element
  /** The names that go with the line, in the tray's last row. */
  chips?: JSX.Element
  compact?: boolean
  /** The key before a compact box's line. */
  lead?: JSX.Element
  /** The foot's keys. */
  tools?: JSX.Element
  /** Keys beside Send. */
  keys?: JSX.Element
  /** What works on the line as it is written (the reference menu), over the foot. */
  menu?: (editor: Accessor<TextEditorAdapter | undefined>) => JSX.Element
  /** The whole of a text a line sent before brought back into the box. */
  load: LoadText
  boxRef?: (el: HTMLTextAreaElement) => void
  onFocus?: (on: boolean) => void
  /** A key the surface takes for itself: true when it did. */
  onKey?: (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }, composing: boolean) => boolean
}) => {
  let box: HTMLTextAreaElement | undefined
  const [editor, setEditor] = createSignal<TextEditorAdapter>()
  const ime = imeController(() => untrack(() => props.submit()))
  onSettled(() => ime.dispose)
  const texts = composerTexts({
    held: () => props.texts,
    set: (next) => props.onTexts(next),
    field: () => box,
    editor: () => untrack(editor),
    load: (hash) => untrack(() => props.load)(hash),
  })
  // A file may be let go anywhere on the page while the box is in front, and the box shows where it will land. Whether it
  // is in front is settled as the drag comes in, before the file input's own listeners read `target`.
  let frame: HTMLElement | undefined
  const [reach, setReach] = createSignal(false)
  const [foreign, setForeign] = createSignal(false)
  const [landed, setLanded] = createSignal(false)
  onSettled(() => {
    const enter = (e: DragEvent) => {
      setReach(!!frame && inFront(frame))
      setForeign([...(e.dataTransfer?.items ?? [])].some((item) => item.kind === "file" && isForeign(item.type)))
      flush()
    }
    addEventListener("dragenter", enter, { capture: true })
    return () => removeEventListener("dragenter", enter, { capture: true })
  })
  const recalled = () => {
    if (!props.recall()) return false
    requestAnimationFrame(() => box?.setSelectionRange(box.value.length, box.value.length))
    return true
  }
  const field = () => (
    <textarea
      ref={[
        (el) => {
          box = el
          setEditor(textFieldAdapter(el))
          props.boxRef?.(el)
        },
        autosize(() => props.text),
      ]}
      value={props.text}
      placeholder={props.placeholder}
      aria-label={props.label}
      disabled={props.disabled}
      enterkeyhint="enter"
      onInput={(e) => {
        texts.typed()
        props.onText(e.currentTarget.value)
      }}
      onPaste={(e) => {
        if (texts.paste(e.clipboardData?.getData("text/plain") ?? "")) e.preventDefault()
      }}
      onFocus={() => props.onFocus?.(true)}
      onBlur={() => props.onFocus?.(false)}
      onCompositionStart={ime.compositionStart}
      onCompositionEnd={ime.compositionEnd}
      onKeyDown={(e) => {
        if (e.defaultPrevented) return // the reference menu took it
        const composing = e.isComposing || ime.compositionActive()
        const mod = e.metaKey || e.ctrlKey
        if (!composing && mod && !e.shiftKey && e.key.toLowerCase() === "z" && texts.undo()) e.preventDefault()
        else if (props.onKey?.(e, composing)) return
        else if (e.key === "ArrowUp" && !composing && !mod && !e.shiftKey && !e.altKey && recalled()) e.preventDefault()
        else if (e.key === "Escape" && !composing && props.revising) props.revising.cancel()
        else ime.keyDown(e)
      }}
    />
  )
  const submitKeys = () => (
    <>
      {props.keys}
      <Show when={!props.busy || props.waits}>
        <Tip
          label={t(props.busy ? "composer.queue" : "composer.send")}
          shortcut="mod+enter"
          type="submit"
          class="send"
          disabled={props.disabled || !props.ready}
          onPointerDown={keepFocus}
        >
          <Send />
        </Tip>
      </Show>
      <Show when={props.busy}>
        <Tip
          label={t("composer.stop")}
          class={{ send: true, quiet: props.waits }}
          onPointerDown={keepFocus}
          onClick={() => props.stop()}
        >
          <Stop />
        </Tip>
      </Show>
    </>
  )
  return (
    <form
      class={["composer", { compact: !!props.compact }, props.class]}
      data-disabled={props.disabled ? "" : undefined}
      inert={props.disabled || undefined}
      onSubmit={(e) => {
        e.preventDefault()
        if (!props.disabled) props.submit()
      }}
    >
      <FileInput
        class="contents"
        role="group"
        aria-label={t("composer.texts")}
        multiple
        controller={props.files}
        accept={pickerAccept(TEXT_FILES)}
        maxFiles={room(props.texts)}
        validate={(file) => refusalOf(file, props.texts)}
        onValueChange={(_held, details) => {
          details.cancel() // read here and now: the input itself holds nothing
          void texts.files(details.added).then((taken) => taken && setLanded(true))
        }}
        onReject={([first]) => {
          const why = first?.reasons[0]
          if (why === "too-many-files") texts.refuse("composer.fileTooMany")
          else texts.refuse(why === "composer.fileTooLarge" ? "composer.fileTooLarge" : "composer.fileKind")
        }}
      >
        <FileInputDropzone
          ref={(el: HTMLElement) => (frame = el)}
          class="box"
          target={reach() ? "document" : undefined}
          data-foreign={foreign() ? "" : undefined}
          data-landed={landed() ? "" : undefined}
          onAnimationEnd={(e: AnimationEvent) => {
            if (e.target === e.currentTarget) setLanded(false)
          }}
          // The whole box is the input: a press on its padding, a strip or the foot lands in the text, never blurs it.
          onPointerDown={(e: PointerEvent) => {
            const at = e.target as HTMLElement
            if (at.closest("button, textarea, [popover], [role=radio]")) return
            e.preventDefault()
            ;(at.closest(".note")?.querySelector("textarea") ?? box)?.focus()
          }}
        >
          <div class="tray">
            <Show when={props.revising}>
              {(r) => (
                <TrayItem class="revise">
                  <div class="strip-line">
                    <button
                      type="button"
                      class="bare"
                      aria-label={t("composer.showTurn")}
                      onPointerDown={keepFocus}
                      onClick={() => r().locate()}
                    >
                      <Edit aria-hidden="true" />
                      {t("composer.revising", { turn: r().turn })}
                    </button>
                    <span class="spacer" />
                    <StripKey label={t("composer.cancelRevise")} onClick={() => r().cancel()}>
                      <Close />
                    </StripKey>
                  </div>
                </TrayItem>
              )}
            </Show>
            <Show when={props.next}>
              {(n) => (
                <TrayItem class="next" data-parked={n().parked ? "" : undefined}>
                  <div class="strip-line">
                    <Waiting aria-hidden="true" />
                    <span class="state">{t(n().parked ? "composer.nextParked" : "composer.next")}</span>
                    <span class="words">{n().words}</span>
                    <Show when={n().parked}>
                      <StripKey label={t("composer.nextSend")} onClick={() => n().send()}>
                        <Send />
                      </StripKey>
                    </Show>
                    <StripKey label={t("composer.nextBack")} onClick={() => n().takeBack()}>
                      <Edit />
                    </StripKey>
                    <StripKey label={t("composer.nextDrop")} onClick={() => n().drop()}>
                      <Close />
                    </StripKey>
                  </div>
                </TrayItem>
              )}
            </Show>
            {props.tray}
            <Show when={props.texts.length > 0}>
              <TrayItem>
                <TextCards of={props.texts} load={props.load} expand={texts.expand} remove={texts.drop} />
              </TrayItem>
            </Show>
            {props.chips}
          </div>
          <Show
            when={!props.compact}
            fallback={
              <div class="line-row">
                {props.lead}
                {field()}
                {submitKeys()}
              </div>
            }
          >
            {field()}
            {props.menu?.(editor)}
            <div class="foot">
              <Toolbar class="tools" aria-label={t("composer.tools")}>
                {props.tools}
              </Toolbar>
              {submitKeys()}
            </div>
          </Show>
        </FileInputDropzone>
      </FileInput>
    </form>
  )
}
