// What a box does with the texts brought to it (text-attachments.ts): a long paste becomes a card instead of flooding the
// box, and undo right after it (the next key, before anything else is typed) puts the words in the box after all; files are
// read and taken up to the turn's limit; any card's words can go back into the box. Every one of these reaches the box
// through its editor, so the browser's own undo steps over it.
import type { TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import type { TextEditorAdapter } from "@ui-sdk/solid/trigger-menu"
import { type Key, t } from "./i18n.ts"
import { fits, full, isLongPaste, named, pasted, readTextFile } from "./text-attachments.ts"
import { notify } from "./toast.ts"

export const composerTexts = (box: {
  readonly held: () => readonly TextAttachment[]
  readonly set: (next: readonly TextAttachment[]) => void
  readonly field: () => HTMLTextAreaElement | undefined
  readonly editor: () => TextEditorAdapter | undefined
}) => {
  /** The card the last paste became, and where in the box its words would have gone. */
  let last: { readonly item: TextAttachment; readonly start: number; readonly end: number } | undefined
  const drop = (item: TextAttachment) => box.set(box.held().filter((a) => a.name !== item.name))
  const write = (text: string, at: { start: number; end: number }) => box.editor()?.replace(at, text)
  const refuse = (key: Key) => notify.error(t(key))
  return {
    drop,
    /** True when the paste was taken as a card. */
    paste: (text: string): boolean => {
      const field = box.field()
      last = undefined
      if (!field || !isLongPaste(text) || full(box.held()) || !fits(text)) return false
      const item = pasted(box.held(), text)
      last = { item, start: field.selectionStart, end: field.selectionEnd }
      box.set([...box.held(), item])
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
      const field = box.field()
      if (!field) return
      last = undefined
      write(item.text, { start: field.selectionStart, end: field.selectionEnd })
      drop(item)
    },
    files: async (files: readonly File[]): Promise<void> => {
      const read = await Promise.all(files.map(async (file) => ({ file, text: await readTextFile(file) })))
      let next = box.held()
      for (const { file, text } of read) {
        if ("refused" in text) refuse(text.refused)
        else if (full(next)) return (box.set(next), refuse("composer.fileTooMany"))
        else next = [...next, named(next, file, text)]
      }
      box.set(next)
    },
    refuse,
  }
}
