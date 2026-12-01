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
