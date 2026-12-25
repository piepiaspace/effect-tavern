// The texts that ride with a line (#369): a long paste, a passage quoted from a reply, a file of plain text. One contract
// carries all three (runtime prompt-input.ts `TextAttachment`), so what is sent comes back whole when its turn is
// revised; where a text came from is told by the neutral name it was given here, and only a file keeps its own.
import {
  attachmentBytes,
  attachmentExcerpt,
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_LINE_THRESHOLD,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_TURN_ATTACHMENT_BYTES,
  type TextAttachment,
  type TextAttachmentMediaType,
  utf8Bytes,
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

/** Human-readable byte size (B / KB / MB). */
export const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`
}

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
export const usedBytes = (held: readonly TextAttachment[]): number =>
  held.reduce((total, item) => total + attachmentBytes(item), 0)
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
  /^(quote|pasted)(-\d+)?\.txt$/.test(a.name)
    ? attachmentExcerpt(a).trim().split("\n", 1)[0].slice(0, 120) || a.name
    : a.name

/** A text a card can hold: valid UTF-8 with no NUL, and fits in the turn's remaining 8 MiB budget. */
export const fits = (text: string, held: readonly TextAttachment[] = []): boolean =>
  validateAttachmentText(text) === true && utf8Bytes(text) + usedBytes(held) <= MAX_TURN_ATTACHMENT_BYTES

/** Why a file is not taken, by the words that say so; none for one that may be read. */
export const refusalOf = (
  file: File,
  held: readonly TextAttachment[] = [],
): "composer.fileKind" | "composer.fileTooLarge" | null =>
  !mediaOf(file.name)
    ? "composer.fileKind"
    : file.size + usedBytes(held) > MAX_TURN_ATTACHMENT_BYTES
      ? "composer.fileTooLarge"
      : null
/** The file's text, or why there is none: bytes that are not UTF-8, or a NUL among them, are no text. */
export const readTextFile = async (
  file: File,
  held: readonly TextAttachment[] = [],
): Promise<Omit<TextAttachment, "name"> | { readonly refused: Key }> => {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
    if (text.includes("\0")) return { refused: "composer.fileNotText" }
    const normalized = text.replace(/\r\n?/g, "\n")
    if (utf8Bytes(normalized) + usedBytes(held) > MAX_TURN_ATTACHMENT_BYTES) return { refused: "composer.fileTooLarge" }
    return { mediaType: mediaOf(file.name)!, text: normalized }
  } catch {
    return { refused: "composer.fileNotText" }
  }
}
export const named = (held: readonly TextAttachment[], file: File, read: Omit<TextAttachment, "name">) => ({
  name: free(held, file.name),
  ...read,
})

/** Two lines' texts together, the first's before the second's, as many as one turn may carry within 8 MiB. */
export const joinTexts = (a: readonly TextAttachment[], b: readonly TextAttachment[]): readonly TextAttachment[] => {
  const all = [...a]
  let bytes = usedBytes(all)
  for (const item of b) {
    const size = attachmentBytes(item)
    if (full(all) || bytes + size > MAX_TURN_ATTACHMENT_BYTES) continue
    all.push({ ...item, name: free(all, item.name) })
    bytes += size
  }
  return all
}
