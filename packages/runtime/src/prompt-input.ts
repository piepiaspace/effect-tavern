// Shared by the browser, wire decoders and prompt compilers. Attachments stay opaque, including imported drafts.
import { Schema } from "effect"
import { ResourceId } from "./ids.ts"

export const MAX_ATTACHMENT_BYTES = 262_144 // 256 KiB UTF-8
export const MAX_ATTACHMENTS_PER_TURN = 4
export const LONG_PASTE_CHAR_THRESHOLD = 1_000
export const LONG_PASTE_LINE_THRESHOLD = 20

export const TextAttachmentMediaType = Schema.Literals(["text/plain", "text/markdown", "text/yaml", "application/json"])

export type TextAttachmentMediaType = typeof TextAttachmentMediaType.Type
const encoder = new TextEncoder()
export const validateAttachmentText = (text: string) =>
  text.includes("\0")
    ? "Attachment contains NUL"
    : encoder.encode(text).length > MAX_ATTACHMENT_BYTES
      ? "Attachment exceeds 256 KiB"
      : true

export const TextAttachment = Schema.Struct({
  name: Schema.String,
  mediaType: TextAttachmentMediaType,
  text: Schema.String.check(Schema.makeFilter(validateAttachmentText)),
})
export type TextAttachment = typeof TextAttachment.Type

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
  attachments: Schema.optionalKey(Schema.Array(TextAttachment).check(Schema.isMaxLength(MAX_ATTACHMENTS_PER_TURN))),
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

const escapeXml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
export const formatAttachments = (attachments?: readonly TextAttachment[]) =>
  attachments?.length
    ? [
        "<reference_attachments>",
        ...attachments.map(
          ({ name, mediaType, text }) =>
            `<attachment name="${escapeXml(name).replaceAll('"', "&quot;")}" media_type="${mediaType}">\n${escapeXml(text)}\n</attachment>`,
        ),
        "</reference_attachments>",
      ].join("\n")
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
          ({ kind, label, id }) =>
            `- ${kind} ${escapeXml(JSON.stringify(label))} id=${escapeXml(JSON.stringify(id).slice(1, -1))} -> read with ${reader[kind]}`,
        ),
        "</references>",
      ].join("\n")
    : ""
