// Shared by the browser, wire decoders and prompt compilers. Attachments stay opaque, including imported drafts.
import { Schema } from "effect"
import { ObjectId, ResourceId } from "./ids.ts"

export const MAX_TURN_ATTACHMENT_BYTES = 8 * 1024 * 1024 // 8 MiB UTF-8 total per turn
export const MAX_ATTACHMENTS_PER_TURN = 8
export const MAX_HISTORY_ATTACHMENT_BYTES = 65_536 // 64 KiB UTF-8 inline budget for past turns
export const MAX_AGENT_LINE_ATTACHMENT_BYTES = 16 * 1024 // 16 KiB UTF-8 inline budget of one Agent line
export const LONG_PASTE_CHAR_THRESHOLD = 1_000
export const LONG_PASTE_LINE_THRESHOLD = 20

export const TextAttachmentMediaType = Schema.Literals(["text/plain", "text/markdown", "text/yaml", "application/json"])

export type TextAttachmentMediaType = typeof TextAttachmentMediaType.Type
const encoder = new TextEncoder()
export const utf8Bytes = (text: string): number => encoder.encode(text).length

/** A text that goes with a line: whole as it is sent; on its written node, its opening, its size and the hash its body
 *  is kept under (attachment-cas.ts). */
export const TextAttachment = Schema.Struct({
  name: Schema.String,
  mediaType: TextAttachmentMediaType,
  text: Schema.optionalKey(
    Schema.String.check(Schema.makeFilter((text) => !text.includes("\0") || "Attachment contains NUL")),
  ),
  hash: Schema.optionalKey(ObjectId),
  byteLen: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  preview: Schema.optionalKey(Schema.String),
}).check(Schema.makeFilter((a) => a.text !== undefined || a.hash !== undefined || "Attachment has no text"))
export type TextAttachment = typeof TextAttachment.Type

/** A text's own size stands over the one it came with. */
export const attachmentBytes = (a: TextAttachment): number =>
  a.text === undefined ? (a.byteLen ?? 0) : utf8Bytes(a.text)
export const totalBytes = (list: readonly TextAttachment[]): number => list.reduce((n, a) => n + attachmentBytes(a), 0)
/** Its first words, never ending on half a character. */
export const attachmentExcerpt = (a: TextAttachment): string =>
  a.preview ?? (a.text ?? "").slice(0, 160).replace(/[\uD800-\uDBFF]$/, "")
export const attachmentHashes = (input?: { readonly attachments?: readonly TextAttachment[] }): ObjectId[] =>
  input?.attachments?.flatMap((a) => a.hash ?? []) ?? []

export const PromptRefKind = Schema.Literals(["card", "draft", "hat", "pack", "provider", "persona", "doc"])

export type PromptRefKind = typeof PromptRefKind.Type
export const PromptRef = Schema.Struct({
  kind: PromptRefKind,
  id: Schema.String,
  label: Schema.String,
})
export type PromptRef = typeof PromptRef.Type

export const PromptInputFields = {
  text: Schema.String,
  note: Schema.optionalKey(Schema.String),
  attachments: Schema.optionalKey(
    Schema.Array(TextAttachment).check(
      Schema.isMaxLength(MAX_ATTACHMENTS_PER_TURN),
      Schema.makeFilter((list) => totalBytes(list) <= MAX_TURN_ATTACHMENT_BYTES || "Attachments exceed 8 MiB"),
    ),
  ),
  refs: Schema.optionalKey(Schema.Array(PromptRef)),
} as const

export const PromptInput = Schema.Struct(PromptInputFields)
export type PromptInput = typeof PromptInput.Type
export const TurnInput = Schema.Struct({ ...PromptInputFields, invoke: Schema.optionalKey(Schema.Array(ResourceId)) })
export type TurnInput = typeof TurnInput.Type

export const filled = (input: Partial<PromptInput> & { invoke?: readonly unknown[] }) =>
  Boolean(
    input.text?.trim() || input.note?.trim() || input.attachments?.length || input.refs?.length || input.invoke?.length,
  )

export const attribute = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
/** The name is an attribute; the text goes in as written, like every block's body, so a card's own markup survives. */
export const attachmentTag = (a: TextAttachment, body = a.text ?? attachmentExcerpt(a), more = "") =>
  `<attachment name="${attribute(a.name)}" media_type="${a.mediaType}"${more}>\n${body}\n</attachment>`
export const formatAttachments = (
  attachments?: readonly TextAttachment[],
  tag: (a: TextAttachment) => string = (a) => attachmentTag(a),
) =>
  attachments?.length
    ? ["<reference_attachments>", ...attachments.map((a) => tag(a)), "</reference_attachments>"].join("\n")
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
