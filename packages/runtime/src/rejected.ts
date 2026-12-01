import { Schema } from "effect"

export class Rejected extends Schema.TaggedError<Rejected>()("tavern/Rejected", { message: Schema.String }) {}
