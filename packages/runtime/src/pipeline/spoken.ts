import { parseJsonText, text, type Message, type Model } from "@effect-tavern/provider/src/call.ts"
import { ModelError } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema } from "effect"

/** `object` asked in words alone: no response format and no tool, so the request is the model's prose request with more
 *  said at its end, and an upstream that caches by prefix reads the one it already has. */
export const spokenObject = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  M: Model,
  schema: S,
  msgs: readonly Message[],
  o: Parameters<typeof text>[2],
) =>
  text(M, msgs, o).pipe(
    Effect.flatMap((r) =>
      Effect.tryPromise({
        try: async () => ({
          value: await Schema.decodeUnknownPromise(schema)(parseJsonText(r.text)),
          usage: r.usage,
        }),
        catch: (cause) => {
          const message = `the reply is not the JSON asked for (finishReason: ${r.finishReason})`
          const model = typeof M.model === "string" ? M.model : M.model.modelId
          return new ModelError({
            message,
            cause,
            fault: { code: "upstream", status: 200, ...(model && { model }), message },
            usage: r.usage,
            ...(r.text && { partial: r.text }),
          })
        },
      }),
    ),
  )
