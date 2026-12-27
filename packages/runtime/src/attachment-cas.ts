// A text that goes with a line, kept apart from its node: the body in the store by its hash (filed as a story's notes and
// a chat's outputs are), its opening and size on the node. A node, a frame and a listing stay light, and a request reads
// the bodies it needs.
import { chatTurnBlobHashes, type ChatTurn } from "./chat.ts"
import type { NodeId, ObjectId } from "./ids.ts"
import * as Log from "./log.ts"
import { attachmentBytes, attachmentExcerpt, utf8Bytes, type PromptInput, type TextAttachment } from "./prompt-input.ts"
import { Rejected } from "./rejected.ts"
import { hashUtf8 } from "./storage.ts"

/** Bodies by hash, all in one read; one that is not there is left out. */
export type ReadBodies = (hashes: readonly ObjectId[]) => ReadonlyMap<ObjectId, string>

/** What a run's tools may read by hash: the attachments and the kept outputs of `turns`, its line's own turn last, and
 *  what its tools put away as it goes. A body still waiting for its write is in `pending`, any other in the store; one
 *  that only another branch names is in neither's reach, whatever the store still holds. */
export const chatBodies = (
  turns: readonly Pick<ChatTurn, "id" | "input" | "steps" | "run">[],
  pending: Map<ObjectId, string>,
  stored: ReadBodies,
) => {
  const held = new Map(
    turns.flatMap(({ id, input, steps }, turn) =>
      [input, ...steps.flatMap((s) => (s.inputs ?? []).map((u) => u.input))].flatMap((entry) =>
        (entry.attachments ?? []).flatMap((a) =>
          a.hash === undefined
            ? []
            : [
                [
                  a.hash,
                  {
                    hash: a.hash,
                    name: a.name,
                    mediaType: a.mediaType,
                    bytes: attachmentBytes(a),
                    preview: attachmentExcerpt(a),
                    node: id,
                    turn,
                  },
                ] as const,
              ],
        ),
      ),
    ),
  )
  const outputs = new Set(turns.flatMap(chatTurnBlobHashes))
  const body = (hash: ObjectId) => pending.get(hash) ?? stored([hash]).get(hash)
  return {
    attachments: () => [...held.values()],
    attachment: (hash: ObjectId) => (held.has(hash) ? body(hash) : undefined),
    read: (hash: ObjectId) => (held.has(hash) || outputs.has(hash) ? body(hash) : undefined),
    keepOutput: (hash: ObjectId, text: string) => {
      outputs.add(hash)
      pending.set(hash, text)
    },
    keepInput: (node: NodeId, turn: number, input: PromptInput) => {
      for (const a of input.attachments ?? []) {
        if (a.hash === undefined) continue
        held.set(a.hash, {
          hash: a.hash,
          name: a.name,
          mediaType: a.mediaType,
          bytes: attachmentBytes(a),
          preview: attachmentExcerpt(a),
          node,
          turn,
        })
      }
    },
  }
}
export type ChatBodies = ReturnType<typeof chatBodies>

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
