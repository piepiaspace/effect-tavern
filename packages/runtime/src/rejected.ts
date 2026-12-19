import { Schema } from "effect"

export class Rejected extends Schema.TaggedError<Rejected>()("tavern/Rejected", { message: Schema.String }) {}

export const toRejected = (cause: unknown): Rejected =>
  cause instanceof Rejected ? cause : new Rejected({ message: cause instanceof Error ? cause.message : String(cause) })
