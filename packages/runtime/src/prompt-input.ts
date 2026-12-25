// Shared by the browser, wire decoders and prompt compilers. Attachments stay opaque, including imported drafts.
import { Schema } from "effect"
import { ObjectId, ResourceId } from "./ids.ts"

export const MAX_TURN_ATTACHMENT_BYTES = 8 * 1024 * 1024 // 8 MiB UTF-8 total per turn
export const MAX_ATTACHMENTS_PER_TURN = 8
export const MAX_HISTORY_ATTACHMENT_BYTES = 65_536 // 64 KiB UTF-8 inline budget for past turns
export const ATTACHMENT_PREVIEW_CHARS = 160
export const LONG_PASTE_CHAR_THRESHOLD = 1_000
export const LONG_PASTE_LINE_THRESHOLD = 20

export const TextAttachmentMediaType = Schema.Literals(["text/plain", "text/markdown", "text/yaml", "application/json"])

export type TextAttachmentMediaType = typeof TextAttachmentMediaType.Type
const encoder = new TextEncoder()
export const utf8Bytes = (text: string): number => encoder.encode(text).length
export const attachmentPreview = (text: string): string => text.slice(0, ATTACHMENT_PREVIEW_CHARS)

export const validateAttachmentText = (text: string) =>
  !text.includes("\0") && utf8Bytes(text) <= MAX_TURN_ATTACHMENT_BYTES

const Str = Schema.String
const opt = Schema.optionalKey
const optStr = Schema.optionalKey(Str)
const Arr = Schema.Array
const Filter = Schema.makeFilter
export const TextAttachment = Schema.Struct({
  name: Str,
  mediaType: TextAttachmentMediaType,
  text: optStr,
  hash: opt(ObjectId),
  byteLen: opt(Schema.Int),
  preview: optStr,
}).check(Filter((a) => !(a.byteLen! < 0) && (a.text != null ? validateAttachmentText(a.text) : !!a.hash)))
export type TextAttachment = typeof TextAttachment.Type

export const attachmentBytes = (a: TextAttachment): number =>
  a.byteLen ?? (a.text !== undefined ? utf8Bytes(a.text) : 0)

export const attachmentExcerpt = (a: TextAttachment): string =>
  a.preview ?? (a.text !== undefined ? attachmentPreview(a.text) : "")

export const attachmentHashes = (input?: { readonly attachments?: readonly TextAttachment[] }): ObjectId[] =>
  input?.attachments?.flatMap((a) => (a.hash ? [a.hash] : [])) ?? []

export const PromptRefKind = Schema.Literals(["card", "draft", "hat", "pack", "provider", "persona", "doc"])

export type PromptRefKind = typeof PromptRefKind.Type
export const PromptRef = Schema.Struct({
  kind: PromptRefKind,
  id: Str,
  label: Str,
})
export type PromptRef = typeof PromptRef.Type

export const PromptInputFields = {
  text: Schema.String,
  note: optStr,
  attachments: opt(
    Arr(TextAttachment).check(
      Filter(
        (list) =>
          list.length <= MAX_ATTACHMENTS_PER_TURN &&
          list.reduce((n, a) => n + (a.text ? utf8Bytes(a.text) : (a.byteLen ?? 0)), 0) <= MAX_TURN_ATTACHMENT_BYTES,
      ),
    ),
  ),
  refs: opt(Arr(PromptRef)),
} as const

export const PromptInput = Schema.Struct(PromptInputFields)
export type PromptInput = typeof PromptInput.Type
export const TurnInput = Schema.Struct({ ...PromptInputFields, invoke: opt(Arr(ResourceId)) })
export type TurnInput = typeof TurnInput.Type

export const filled = (input: Partial<PromptInput> & { invoke?: readonly unknown[] }) =>
  !!(
    input.text?.trim() ||
    input.note?.trim() ||
    input.attachments?.length ||
    input.refs?.length ||
    input.invoke?.length
  )

export const attribute = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

/** The name is an attribute; the text goes in as written, like every block's body, so a card's own markup survives. */
export const formatAttachments = (attachments?: readonly TextAttachment[]) =>
  attachments?.length
    ? `<reference_attachments>\n${attachments
        .map(
          (a) =>
            `<attachment name="${attribute(a.name)}" media_type="${a.mediaType}">\n${a.text ?? a.preview ?? ""}\n</attachment>`,
        )
        .join("\n")}\n</reference_attachments>`
    : ""

const reader = {
  card: "cards_read",
  draft: "cards_read",
  hat: "config_read",
  pack: "config_read",
  provider: "config_read",
  persona: "config_read",
  doc: "docs_read",
}
export const formatReferences = (refs?: readonly PromptRef[]) =>
  refs?.length
    ? [
        "<references>",
        ...refs.map(
          ({ kind, label, id }) => `- ${kind} ${JSON.stringify(label)} id=${id} -> read with ${reader[kind]}`,
        ),
        "</references>",
      ].join("\n")
    : ""
