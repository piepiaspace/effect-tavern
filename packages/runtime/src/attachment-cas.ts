// Externalize text attachment bodies into CAS blobs (SHA-256 ObjectId) so nodes, SSE frames and summaries stay
// lightweight while current-turn prompts read full bodies.
import type { ObjectId } from "./ids.ts"
import { attachmentPreview, utf8Bytes, type PromptInput, type TextAttachment } from "./prompt-input.ts"
import { Rejected } from "./rejected.ts"
import { hashUtf8 } from "./storage.ts"

const externalizeAttachment = (
  a: TextAttachment,
  blobs: Map<ObjectId, string>,
  read?: (hash: ObjectId) => string | undefined,
): { readonly stored: TextAttachment; readonly resolved: TextAttachment } => {
  if (a.text !== undefined) {
    const hash = hashUtf8(a.text)
    const byteLen = utf8Bytes(a.text)
    const preview = attachmentPreview(a.text)
    blobs.set(hash, a.text)
    return {
      stored: { name: a.name, mediaType: a.mediaType, hash, byteLen, preview },
      resolved: { name: a.name, mediaType: a.mediaType, text: a.text, hash, byteLen, preview },
    }
  }
  const hash = a.hash!
  const body = blobs.get(hash) ?? read?.(hash)
  if (body === undefined) throw new Rejected({ message: `attachment ${hash} is not available in this conversation` })
  const byteLen = utf8Bytes(body)
  const preview = attachmentPreview(body)
  blobs.set(hash, body)
  return {
    stored: { name: a.name, mediaType: a.mediaType, hash, byteLen, preview },
    resolved: { name: a.name, mediaType: a.mediaType, text: body, hash, byteLen, preview },
  }
}

export const externalizeInput = <T extends PromptInput>(
  input: T,
  blobs: Map<ObjectId, string>,
  read?: (hash: ObjectId) => string | undefined,
): { readonly stored: T; readonly resolved: T } => {
  if (!input.attachments?.length) return { stored: input, resolved: input }
  const stored: TextAttachment[] = []
  const resolved: TextAttachment[] = []
  for (const a of input.attachments) {
    const next = externalizeAttachment(a, blobs, read)
    stored.push(next.stored)
    resolved.push(next.resolved)
  }
  return {
    stored: { ...input, attachments: stored },
    resolved: { ...input, attachments: resolved },
  }
}

export const hydrateInput = <T extends PromptInput>(input: T, read?: (hash: ObjectId) => string | undefined): T => {
  if (!input.attachments?.length) return input
  let changed = false
  const attachments = input.attachments.map((a) => {
    if (a.text !== undefined || !a.hash) return a
    const body = read?.(a.hash)
    if (body === undefined) return a
    changed = true
    return { ...a, text: body }
  })
  return changed ? { ...input, attachments } : input
}

/** Return a copy of `input` with all attachments matching `hash` removed, or `undefined` if none matched. */
export const withoutAttachment = <T extends PromptInput>(input: T, hash: ObjectId): T | undefined => {
  const list = input.attachments
  if (!list?.some((a) => a.hash === hash)) return undefined
  const remaining = list.filter((a) => a.hash !== hash)
  const { attachments: _, ...rest } = input
  return (remaining.length ? { ...rest, attachments: remaining } : rest) as T
}
