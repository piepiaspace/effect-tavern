// The texts that ride with a line (#369): a long paste, a passage quoted from a reply, a file of plain text. One contract
// carries all three (runtime prompt-input.ts `TextAttachment`), so what is sent comes back whole when its turn is
// revised; where a text came from is told by the neutral name it was given here, and only a file keeps its own. A
// picture is read for the character card inside it (runtime unroll.ts) and goes with the line as that card's JSON.
import {
  attachmentBytes,
  attachmentExcerpt,
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_LINE_THRESHOLD,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_TURN_ATTACHMENT_BYTES,
  type TextAttachment,
  type TextAttachmentMediaType,
  totalBytes,
} from "@effect-tavern/runtime/src/prompt-input.ts"
import { pngCard } from "@effect-tavern/runtime/src/unroll.ts"
import type { Key } from "./i18n.ts"

const MEDIA: Readonly<Record<string, TextAttachmentMediaType>> = {
  txt: "text/plain",
  md: "text/markdown",
  yaml: "text/yaml",
  yml: "text/yaml",
  json: "application/json",
}
const PNG = /\.png$/i
/** The largest picture read for its card. The art is a few MiB, and all of it is in memory while it is read. */
export const MAX_PICTURE_BYTES = 64 * 1024 * 1024
/** The files a line takes. */
export const TEXT_FILES = [...Object.keys(MEDIA).map((ext) => `.${ext}`), ".png"]
/** A dragged file whose type alone says it is none of them; the name is not known until it is dropped. */
export const isForeign = (type: string): boolean =>
  /^(?:image\/(?!png$)|audio\/|video\/|font\/|application\/(?:pdf|zip)$)/.test(type)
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
/** How many more texts go with the turn. */
export const room = (held: readonly TextAttachment[]): number => Math.max(0, MAX_ATTACHMENTS_PER_TURN - held.length)
export const full = (held: readonly TextAttachment[]): boolean => held.length >= MAX_ATTACHMENTS_PER_TURN
/** `bytes` more still go with the turn. */
export const fits = (held: readonly TextAttachment[], bytes: number): boolean =>
  totalBytes(held) + bytes <= MAX_TURN_ATTACHMENT_BYTES
/** A text as it is brought to the box, its words with it. */
export type Whole = TextAttachment & { readonly text: string }
const given =
  (base: string) =>
  (held: readonly TextAttachment[], text: string): Whole => ({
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
    ? `${attachmentExcerpt(a).trim().split("\n", 1)[0].slice(0, 120) || a.name}${a.name.match(/-(\d+)\.txt$/)?.[1] ? ` · ${a.name.match(/-(\d+)\.txt$/)![1]}` : ""}`
    : a.name

/** Why a file is not taken, by the words that say so; none for one that may be read. */
export const refusalOf = (
  file: File,
  held: readonly TextAttachment[],
): "composer.fileKind" | "composer.fileTooLarge" | null => {
  // the card in a picture is what goes with the line, and is weighed against the turn once it is read
  if (PNG.test(file.name)) return file.size > MAX_PICTURE_BYTES ? "composer.fileTooLarge" : null
  return !mediaOf(file.name) ? "composer.fileKind" : fits(held, file.size) ? null : "composer.fileTooLarge"
}
/** The file's text under the name it goes by, or why there is none: bytes that are not UTF-8, or a NUL among them, are
 *  no text, and a picture has one only when a card is in it. */
export const readTextFile = async (file: File): Promise<Whole | { readonly refused: Key }> => {
  try {
    if (PNG.test(file.name)) {
      const text = pngCard(new Uint8Array(await file.arrayBuffer()))
      if (text === undefined) return { refused: "composer.fileNoCard" }
      return { name: file.name.replace(PNG, ".json"), mediaType: "application/json", text }
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
    if (text.includes("\0")) return { refused: "composer.fileNotText" }
    return { name: file.name, mediaType: mediaOf(file.name)!, text: text.replace(/\r\n?/g, "\n") }
  } catch {
    return { refused: "composer.fileNotText" }
  }
}
export const named = (held: readonly TextAttachment[], read: Whole): Whole => ({ ...read, name: free(held, read.name) })

/** Two lines' texts together, the first's before the second's, as many as one turn may carry. */
export const joinTexts = (a: readonly TextAttachment[], b: readonly TextAttachment[]): readonly TextAttachment[] =>
  b.reduce(
    (all, item) =>
      full(all) || !fits(all, attachmentBytes(item)) ? all : [...all, { ...item, name: free(all, item.name) }],
    a,
  )
