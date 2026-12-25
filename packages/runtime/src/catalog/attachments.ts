import { Effect, Schema } from "effect"
import { CapabilityError } from "../capabilities/env.ts"
import { ObjectId } from "../ids.ts"
import { defineOp, type OpContext } from "./op.ts"

const port = (op: string, ctx: OpContext) => {
  if (!ctx.ports.attachments)
    return Effect.fail(
      new CapabilityError({
        capability: "attachments",
        code: "unavailable",
        message: `${op}: no conversation attachment scope`,
      }),
    )
  return Effect.succeed(ctx.ports.attachments)
}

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
  run: (_, ctx) =>
    Effect.flatMap(port("attachments.list", ctx), (p) => Effect.map(p.list(), (attachments) => ({ attachments }))),
})

export const attachmentsReadOp = /* @__PURE__ */ defineOp({
  name: "attachments.read",
  title: "Read a conversation attachment",
  description: "Read a text attachment on the active branch. Use offset and maxBytes for bounded slices.",
  input: Schema.Struct({
    hash: ObjectId,
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    maxBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8 * 1024 * 1024 }))),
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
  run: ({ hash, offset = 0, maxBytes = 8 * 1024 * 1024 }, ctx) =>
    Effect.flatMap(port("attachments.read", ctx), (p) =>
      Effect.flatMap(p.list(), (listed) =>
        Effect.flatMap(p.read(hash), (body) => {
          if (body === undefined)
            return Effect.fail(
              new CapabilityError({
                capability: "attachments",
                code: "rejected",
                message: `attachment ${hash} is not on this conversation branch`,
              }),
            )
          const encoded = new TextEncoder().encode(body)
          let start = Math.min(offset, encoded.length)
          while (start > 0 && start < encoded.length && (encoded[start] & 0xc0) === 0x80) start--
          let end = Math.min(encoded.length, start + maxBytes)
          while (end < encoded.length && end > start && (encoded[end] & 0xc0) === 0x80) end--
          const text = new TextDecoder().decode(encoded.subarray(start, end))
          const metadata = listed.find((a) => a.hash === hash)
          if (!metadata)
            return Effect.fail(
              new CapabilityError({
                capability: "attachments",
                code: "rejected",
                message: `attachment ${hash} is not on this conversation branch`,
              }),
            )
          return Effect.succeed({
            hash,
            name: metadata.name,
            mediaType: metadata.mediaType,
            text,
            offset: start,
            ...(end < encoded.length && { nextOffset: end }),
            length: encoded.length,
          })
        }),
      ),
    ),
})
