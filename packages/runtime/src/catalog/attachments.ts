// The conversation's text attachments as an Agent reads them, from a tool or from code_run: what the active branch holds,
// and one of them whole or by slices. The host lends the scope (chat-session.ts, attachment-cas.ts `chatBodies`),
// so a text only another branch holds is not there to read.
import { Effect, Schema } from "effect"
import { CapabilityError } from "../capabilities/env.ts"
import { ObjectId } from "../ids.ts"
import { MAX_TURN_ATTACHMENT_BYTES } from "../prompt-input.ts"
import { defineOp, type OpContext } from "./op.ts"

const failed = (code: "rejected" | "unavailable", message: string) =>
  new CapabilityError({ capability: "attachments", code, message })
const portOf = (op: string, { ports }: OpContext) =>
  ports.attachments
    ? Effect.succeed(ports.attachments)
    : Effect.fail(failed("unavailable", `${op}: no conversation attachment scope`))

export const attachmentsListOp = /* @__PURE__ */ defineOp({
  name: "attachments.list",
  title: "List conversation attachments",
  description: "List text attachments on the active conversation branch, including the current turn.",
  input: Schema.Record(Schema.String, Schema.Never),
  output: Schema.Struct({
    attachments: Schema.Array(
      Schema.Struct({
        hash: ObjectId,
        name: Schema.String,
        mediaType: Schema.String,
        bytes: Schema.Int,
        preview: Schema.String,
        node: Schema.Natural,
        turn: Schema.Natural,
      }),
    ),
  }),
  effects: {},
  tier: "direct",
  binding: "conversation",
  run: (_, ctx) =>
    Effect.gen(function* () {
      const port = yield* portOf("attachments.list", ctx)
      return { attachments: yield* port.list() }
    }),
})

/** Whether a byte continues a character begun before it. */
const inside = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80

/** The text at UTF-8 byte `offset`, up to `maxBytes` of it and never less than one character: an end that falls inside a
 *  character moves back to its start, so slices taken one from the last's `nextOffset` join to the text exactly. */
const sliceOf = (body: string, offset: number, maxBytes: number) => {
  const bytes = new TextEncoder().encode(body)
  let start = Math.min(offset, bytes.length)
  while (inside(bytes[start])) start--
  let end = Math.min(start + maxBytes, bytes.length)
  while (end > start && inside(bytes[end])) end--
  if (end === start && end < bytes.length) while (inside(bytes[++end]));
  return {
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start, end)),
    offset: start,
    ...(end < bytes.length && { nextOffset: end }),
    length: bytes.length,
  }
}

export const attachmentsReadOp = /* @__PURE__ */ defineOp({
  name: "attachments.read",
  title: "Read a conversation attachment",
  description:
    "Read a text attachment on the active conversation branch, whole unless maxBytes bounds the slice. offset, nextOffset, maxBytes and length count UTF-8 bytes (read_output counts characters); continue from nextOffset until it is absent. In code_run the whole text can be parsed or searched in place.",
  input: Schema.Struct({
    hash: ObjectId,
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    maxBytes: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_TURN_ATTACHMENT_BYTES })),
    ),
  }),
  output: Schema.Struct({
    hash: ObjectId,
    name: Schema.String,
    mediaType: Schema.String,
    text: Schema.String,
    offset: Schema.Int,
    nextOffset: Schema.optionalKey(Schema.Int),
    length: Schema.Int,
  }),
  effects: {},
  tier: "direct",
  binding: "conversation",
  run: ({ hash, offset = 0, maxBytes = MAX_TURN_ATTACHMENT_BYTES }, ctx) =>
    Effect.gen(function* () {
      const port = yield* portOf("attachments.read", ctx)
      const held = (yield* port.list()).find((a) => a.hash === hash)
      const body = held && (yield* port.read(hash))
      if (!held || body === undefined)
        return yield* failed("rejected", `attachment ${hash} is not on this conversation branch`)
      return { hash, name: held.name, mediaType: held.mediaType, ...sliceOf(body, offset, maxBytes) }
    }),
})
