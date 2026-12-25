import { Schema } from "effect"
import { InvalidRequest } from "./errors.ts"

export function readInput<A>(decode: (input: unknown) => A, input: unknown, message = "Invalid request body") {
  try {
    return decode(input)
  } catch (e) {
    if (Schema.isSchemaError(e)) throw new InvalidRequest({ message, cause: e })
    throw e
  }
}

export function routeId<S extends Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  stored?: () => readonly { id: S["Type"] }[],
): S["Type"] {
  // HttpRouter (FindMyWay) has already decoded path parameters once; never decode a second time.
  if (Schema.is(schema)(value)) return value
  const existing = stored?.().find((row) => row.id === value)
  if (existing) return existing.id
  throw new InvalidRequest({ message: "Invalid resource ID" })
}
