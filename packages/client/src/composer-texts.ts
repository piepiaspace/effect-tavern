// What a box does with the texts brought to it (text-attachments.ts): a long paste becomes a card instead of flooding the
// box, and undo right after it (the next key, before anything else is typed) puts the words in the box after all; files are
// read and taken up to the turn's limit; any card's words can go back into the box. Every one of these reaches the box
// through its editor, so the browser's own undo steps over it.
import { type TextAttachment, utf8Bytes } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { TextEditorAdapter } from "@ui-sdk/solid/trigger-menu"
import type { LoadText } from "./attachment-wire.ts"
import { type Key, t } from "./i18n.ts"
import { fits, full, isLongPaste, named, pasted, readTextFile, type Whole } from "./text-attachments.ts"
import { notify } from "./toast.ts"

export const composerTexts = (box: {
  readonly held: () => readonly TextAttachment[]
  readonly set: (next: readonly TextAttachment[]) => void
  readonly field: () => HTMLTextAreaElement | undefined
  readonly editor: () => TextEditorAdapter | undefined
  readonly load: LoadText
}) => {
  /** The card the last paste became, and where in the box its words would have gone. */
  let last: { readonly item: Whole; readonly start: number; readonly end: number } | undefined
  const drop = (item: TextAttachment) => box.set(box.held().filter((a) => a.name !== item.name))
  const write = (text: string, at: { start: number; end: number }) => box.editor()?.replace(at, text)
  const refuse = (key: Key) => notify.error(t(key))
  return {
    drop,
    /** True when the paste was taken as a card. */
    paste: (text: string): boolean => {
      const field = box.field()
      last = undefined
      const held = box.held()
      if (!field || !isLongPaste(text) || text.includes("\0") || full(held) || !fits(held, utf8Bytes(text)))
        return false
      const item = pasted(held, text)
      last = { item, start: field.selectionStart, end: field.selectionEnd }
      box.set([...held, item])
      return true
    },
    /** Something else was typed: undo is the browser's again. */
    typed: (): void => void (last = undefined),
    /** ⌘Z right after a paste became a card. */
    undo: (): boolean => {
      const was = last
      last = undefined
      if (!was || !box.held().some((a) => a.name === was.item.name)) return false
      write(was.item.text, was) // before the card goes: a store read while the field is being written puts its old words back
      drop(was.item)
      return true
    },
    expand: (item: TextAttachment): void => {
      last = undefined
      const put = (text: string) => {
        const field = box.field()
        if (!field) return
        write(text, { start: field.selectionStart, end: field.selectionEnd })
        drop(item)
      }
      if (item.text !== undefined) return put(item.text)
      if (!item.hash) return
      void box.load(item.hash).then(
        // the box may have gone on to another line meanwhile
        (text) => box.held().some((a) => a.name === item.name && a.hash === item.hash) && put(text),
        () => refuse("common.loadFailed"),
      )
    },
    /** True when any of them was taken. */
    files: async (files: readonly File[]): Promise<boolean> => {
      const read = await Promise.all(files.map(readTextFile))
      const before = box.held()
      let next = before
      for (const text of read) {
        if ("refused" in text) refuse(text.refused)
        else if (full(next)) {
          refuse("composer.fileTooMany")
          break
        } else if (!fits(next, utf8Bytes(text.text))) refuse("composer.fileTooLarge")
        else next = [...next, named(next, text)]
      }
      if (next === before) return false
      box.set(next)
      return true
    },
    refuse,
  }
}
