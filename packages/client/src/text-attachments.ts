// The texts that ride with a line (#369): a long paste, a passage quoted from a reply, a file of plain text. One contract
// carries all three (runtime prompt-input.ts `TextAttachment`), so what is sent comes back whole when its turn is
// revised; where a text came from is told by the neutral name it was given here, and only a file keeps its own.
import {
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_LINE_THRESHOLD,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_TURN,
  type TextAttachment,
  type TextAttachmentMediaType,
  validateAttachmentText,
} from "@effect-tavern/runtime/src/prompt-input.ts"
import type { Key } from "./i18n.ts"

const MEDIA: Readonly<Record<string, TextAttachmentMediaType>> = {
  txt: "text/plain",
  md: "text/markdown",
  yaml: "text/yaml",
  yml: "text/yaml",
  json: "application/json",
}
export const TEXT_FILES = Object.keys(MEDIA).map((ext) => `.${ext}`)
const mediaOf = (name: string): TextAttachmentMediaType | undefined => MEDIA[name.split(".").at(-1)!.toLowerCase()]

/** A paste too long to read in the box: over the characters or the lines the contract sets, not at them. */
export const isLongPaste = (text: string): boolean =>
  text.length > LONG_PASTE_CHAR_THRESHOLD || text.split(/\r\n?|\n/).length > LONG_PASTE_LINE_THRESHOLD

/** `name`, numbered past the ones already held. */
const free = (held: readonly TextAttachment[], name: string): string => {
  const dot = name.lastIndexOf(".")
  for (let n = 1; ; n++) {
    const next = n === 1 ? name : `${name.slice(0, dot)}-${n}${name.slice(dot)}`
    if (!held.some((a) => a.name === next)) return next
  }
}
export const full = (held: readonly TextAttachment[]): boolean => held.length >= MAX_ATTACHMENTS_PER_TURN
const given =
  (base: string) =>
  (held: readonly TextAttachment[], text: string): TextAttachment => ({
    name: free(held, `${base}.txt`),
    mediaType: "text/plain",
    text: text.replace(/\r\n?/g, "\n"),
  })
export const pasted = given("pasted")
export const quoted = given("quote")
export const isQuote = (a: TextAttachment): boolean => /^quote(-\d+)?\.txt$/.test(a.name)
/** A text as it is called where it is shown: a file by its name, a paste or a quote by its first words. */
export const titleOf = (a: TextAttachment): string =>
  /^(quote|pasted)(-\d+)?\.txt$/.test(a.name) ? a.text.trim().split("\n", 1)[0].slice(0, 120) || a.name : a.name

/** A text a card can hold: no larger than the contract lets one be, and plain text. */
export const fits = (text: string): boolean => validateAttachmentText(text) === true

/** Why a file is not taken, by the words that say so; none for one that may be read. */
export const refusalOf = (file: File): "composer.fileKind" | "composer.fileTooLarge" | null =>
  !mediaOf(file.name) ? "composer.fileKind" : file.size > MAX_ATTACHMENT_BYTES ? "composer.fileTooLarge" : null
/** The file's text, or why there is none: bytes that are not UTF-8, or a NUL among them, are no text. */
export const readTextFile = async (file: File): Promise<Omit<TextAttachment, "name"> | { readonly refused: Key }> => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
    return fits(text)
      ? { mediaType: mediaOf(file.name)!, text: text.replace(/\r\n?/g, "\n") }
      : { refused: "composer.fileNotText" }
  } catch {
    return { refused: "composer.fileNotText" }
  }
}
export const named = (held: readonly TextAttachment[], file: File, read: Omit<TextAttachment, "name">) => ({
  name: free(held, file.name),
  ...read,
})

/** Two lines' texts together, the first's before the second's, as many as one turn may carry. */
export const joinTexts = (a: readonly TextAttachment[], b: readonly TextAttachment[]): readonly TextAttachment[] => {
  const all = [...a]
  for (const item of b) if (!full(all)) all.push({ ...item, name: free(all, item.name) })
  return all
}
