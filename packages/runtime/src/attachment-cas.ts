// A text that goes with a line, kept apart from its node: the body in the store by its hash (filed as a story's notes and
// a chat's outputs are), its opening and size on the node. A node, a frame and a listing stay light, and a request reads
// the bodies it needs.
import type { NodeId, ObjectId } from "./ids.ts"
import * as Log from "./log.ts"
import { attachmentBytes, attachmentExcerpt, utf8Bytes, type PromptInput, type TextAttachment } from "./prompt-input.ts"
import { Rejected } from "./rejected.ts"
import { hashUtf8 } from "./storage.ts"
import { chatTurnBlobHashes } from "./chat.ts"
import type { ChatTurn } from "./chat.ts"

/** Bodies by hash, all in one read; one that is not there is left out. */
export type ReadBodies = (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>

export const scopedAttachments = <T extends Log.Noded & { readonly input: PromptInput }>(
  turns: readonly T[],
  readBody: (hash: ObjectId) => string | undefined,
) => {
  const held = new Map<ObjectId, TextAttachment & { readonly node: NodeId; readonly turn: number }>()
  for (const [index, turn] of turns.entries())
    for (const a of turn.input.attachments ?? []) if (a.hash) held.set(a.hash, { ...a, node: turn.id, turn: index })
  return {
    list: () =>
      [...held].map(([hash, a]) => ({
        hash,
        name: a.name,
        mediaType: a.mediaType,
        bytes: a.byteLen ?? attachmentBytes(a),
        preview: a.preview ?? attachmentExcerpt(a),
        node: a.node,
        turn: a.turn,
      })),
    read: (hash: ObjectId) => (held.has(hash) ? readBody(hash) : undefined),
  }
}

export const scopedChatBodies = <T extends Log.Noded & Pick<ChatTurn, "input" | "steps" | "run">>(
  turns: readonly T[],
  pending: Map<ObjectId, string>,
  read: ReadBodies,
) => {
  const attachments = scopedAttachments(turns, (hash) => pending.get(hash) ?? read([hash]).get(hash))
  const outputs = new Set(turns.flatMap(chatTurnBlobHashes))
  return {
    attachments,
    read: (hash: ObjectId) =>
      pending.get(hash) ?? attachments.read(hash) ?? (outputs.has(hash) ? read([hash]).get(hash) : undefined),
    keepOutput: (hash: ObjectId, body: string) => {
      outputs.add(hash)
      pending.set(hash, body)
    },
  }
}

const mapped = <T extends PromptInput>(input: T, f: (a: TextAttachment) => TextAttachment): T =>
  input.attachments?.length ? { ...input, attachments: input.attachments.map(f) } : input

/** The input with every body `read` still has in place. */
export const hydrateInput = <T extends PromptInput>(input: T, read: ReadBodies): T => {
  const wanted = input.attachments?.flatMap((a) => (a.text === undefined ? (a.hash ?? []) : []))
  if (!wanted?.length) return input
  const bodies = read(wanted)
  return mapped(input, (a) => {
    const text = a.text ?? (a.hash && bodies.get(a.hash))
    return text === undefined ? a : { ...a, text }
  })
}

/** The input as its node keeps it, each body put in `bodies` under its own hash (never the one it came with). */
export const storedInput = <T extends PromptInput>(input: T, bodies: Map<ObjectId, string>): T =>
  mapped(input, ({ name, mediaType, text, ...kept }) => {
    if (text === undefined) return { name, mediaType, ...kept }
    const hash = hashUtf8(text)
    bodies.set(hash, text)
    return { name, mediaType, hash, byteLen: utf8Bytes(text), preview: attachmentExcerpt({ name, mediaType, text }) }
  })

/** A line about to be asked: `resolved`, whole, for its request, and `stored`, as its node keeps it. Refused when a body
 *  it names is no longer in the conversation. */
export const externalizeInput = <T extends PromptInput>(input: T, bodies: Map<ObjectId, string>, read: ReadBodies) => {
  const resolved = hydrateInput(input, read)
  const gone = resolved.attachments?.find((a) => a.text === undefined)
  if (gone) throw new Rejected({ message: `attachment ${gone.name} is no longer in this conversation` })
  return { resolved, stored: storedInput(resolved, bodies) }
}

/** The input without the attachments `gone` picks; undefined when it holds none of them. */
export const withoutAttachments = <T extends PromptInput>(
  input: T,
  gone: (hash: ObjectId) => boolean,
): T | undefined => {
  const { attachments = [], ...rest } = input
  const left = attachments.filter((a) => a.hash === undefined || !gone(a.hash))
  if (left.length === attachments.length) return undefined
  return (left.length ? { ...rest, attachments: left } : rest) as T
}

/** One attachment taken off a node, its words kept; undefined when the node has no such attachment. */
export const detach = <T extends Log.Noded & { readonly input: PromptInput }>(
  log: Log.Log<T>,
  id: NodeId,
  hash: string,
): Log.Written<T> | undefined => {
  const node = log.nodes.get(id)
  const input = node && withoutAttachments(node.input, (h) => h === hash)
  return node && input && Log.replace(log, { ...node, input })
}
