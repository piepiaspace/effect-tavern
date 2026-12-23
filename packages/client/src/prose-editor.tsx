// A turn's text editable where it stands: a story's prose as the paragraphs the reader drew (App.tsx's Edit), and a chat
// reply as the Markdown it was written in (chat-turn.tsx's Supply).
import { onSettled } from "solid-js"
import { autosize } from "./autosize.ts"
import { Check, Close } from "./icons.tsx"
import { imeController } from "./ime.ts"
import { blocks } from "./markdown.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

const paragraphs = blocks // the reader's own cut, so the editor opens on the paragraphs the reader drew

/** The prose in place, editable (Edit): the same paragraphs made contenteditable, so not a glyph moves when the editor
 *  opens (a textarea re-flowed the whole turn: its own padding, and a blank line where the paragraph gap was). The
 *  host is a rich one, so Enter is a paragraph as the browser makes it (a <p>, with the reader's gap) and ⇧↵ a newline
 *  in it, both what innerText reads back and `paragraphs` splits (in prose that newline is a paragraph on the way back); formatting and pasted markup are refused, text is
 *  text. ⌘↵ hands it to `onDone` (a sibling with that prose: the caller's to send), Escape
 *  cancels, and so does sending it unchanged or empty. Two keys under it do the same for a touch screen, which has
 *  neither. The paragraphs are plain DOM the editor fills once: the player's typing mutates them, and nothing reactive
 *  must own what it did not write. */
export const ProseEditor = (props: { text: string; label: string; onDone: (text?: string) => void }) => {
  let box!: HTMLDivElement
  const submit = () => {
    const t = paragraphs(box.innerText).join("\n\n")
    props.onDone(t && t !== paragraphs(props.text).join("\n\n") ? t : undefined)
    return true
  }
  // oxlint-disable-next-line solid/reactivity -- submit runs inside the keydown handler, where its reads are current
  const ime = imeController(submit)
  onSettled(() => {
    for (const p of paragraphs(props.text)) box.append(Object.assign(document.createElement("p"), { textContent: p }))
    document.execCommand("defaultParagraphSeparator", false, "p")
    box.focus()
    const end = box.lastChild?.lastChild ?? box // the caret inside the last paragraph's text, after its last character
    getSelection()?.collapse(end, end.textContent?.length ?? 0)
    return ime.dispose
  })
  return (
    <>
      <div
        class="editor"
        contenteditable="true"
        aria-label={props.label}
        ref={(el) => (box = el)}
        onBeforeInput={(e) => e.inputType.startsWith("format") && e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault()
          const text = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r?\n{2,}/g, "\n")
          document.execCommand("insertText", false, text)
        }}
        onCompositionStart={ime.compositionStart}
        onCompositionEnd={ime.compositionEnd}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.isComposing && !ime.compositionActive()) props.onDone()
          else ime.keyDown(e)
        }}
      />
      <EditKeys cancel={() => props.onDone()} submit={submit} />
    </>
  )
}

/** A reply's source in place, every character of it kept: fences, indents, tables and lone newlines mean something in
 *  Markdown. The keys are the prose editor's. */
export const SourceEditor = (props: { text: string; label: string; onDone: (text?: string) => void }) => {
  let box!: HTMLTextAreaElement
  const submit = () => {
    props.onDone(box.value.trim() && box.value !== props.text ? box.value : undefined)
    return true
  }
  // oxlint-disable-next-line solid/reactivity -- submit runs inside the keydown handler, where its reads are current
  const ime = imeController(submit)
  onSettled(() => {
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
    return ime.dispose
  })
  return (
    <>
      <textarea
        class="editor"
        aria-label={props.label}
        ref={[(el) => (box = el), autosize(() => props.text)]}
        defaultValue={props.text}
        onCompositionStart={ime.compositionStart}
        onCompositionEnd={ime.compositionEnd}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !e.isComposing && !ime.compositionActive()) props.onDone()
          else ime.keyDown(e)
        }}
      />
      <EditKeys cancel={() => props.onDone()} submit={submit} />
    </>
  )
}

const EditKeys = (props: { cancel: () => void; submit: () => void }) => (
  <div class="editkeys">
    <Tip label={t("common.cancel")} shortcut="esc" class="icon" onClick={() => props.cancel()}>
      <Close />
    </Tip>
    <Tip label={t("common.save")} shortcut="mod+enter" class="icon" onClick={() => props.submit()}>
      <Check />
    </Tip>
  </div>
)
