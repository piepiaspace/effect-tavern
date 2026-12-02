import { Schema } from "effect"
import { CheckpointConflict, CheckpointStanding } from "@effect-tavern/runtime/src/storage.ts"
import { ServerCode } from "./term/codes.ts"

export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()("tavern/InvalidRequest", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
}) {}

export class Refused extends Schema.TaggedError<Refused>()("tavern/Refused", {
  code: Schema.Literals([
    "cannot-reuse-story",
    "no-card",
    "card-exists",
    "card-invalid",
    "card-changed",
    "no-depot",
    "depot-unreadable",
    "depot-is-card",
    "link-unreadable",
    "too-large",
  ]),
  message: Schema.String,
  status: Schema.optional(Schema.Number),
}) {}

export class PreviewError extends Schema.TaggedError<PreviewError>()("tavern/PreviewError", {
  status: Schema.Literals([400, 404]),
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

/** A story the request names that the library does not hold: a 404 on the wire. */
export class NoStory extends Schema.TaggedError<NoStory>()("tavern/NoStory", { id: Schema.Number }) {
  readonly code = "not-found" as const
  override get message() {
    const { id } = this
    return `no story ${id}`
  }
}

export class Busy extends Schema.TaggedError<Busy>()("tavern/Busy", {}) {
  readonly code = "busy" as const
  override get message() {
    return "story is busy: a turn is in flight"
  }
}

export class MissingPack extends Schema.TaggedError<MissingPack>()("tavern/MissingPack", { id: Schema.String }) {
  override get message() {
    const { id } = this
    return "no pack " + id
  }
}

export class CheckpointRefused extends Schema.TaggedError<CheckpointRefused>()("tavern/CheckpointRefused", {
  detail: Schema.Union([
    Schema.Struct({ code: Schema.Literal("no-checkpoint") }),
    Schema.Struct({ code: Schema.Literal("checkpoint-conflict"), conflict: CheckpointConflict }),
    Schema.Struct({
      code: Schema.Literal("checkpoint-changed"),
      standing: CheckpointStanding,
      rev: Schema.optionalKey(Schema.String),
    }),
  ]),
}) {
  override get message() {
    const { detail } = this
    return detail.code
  }
}

export class LibraryHeld extends Schema.TaggedError<LibraryHeld>()("tavern/LibraryHeld", {
  file: Schema.String,
  pid: Schema.Number,
}) {
  readonly code = "library-held" as const
  override get message() {
    const { file, pid } = this
    return (
      `${file} is open in process ${pid}, a running tavern: pass --server <its address> to use it, ` +
      `or --data <another directory>`
    )
  }
}

export class LibraryNewer extends Schema.TaggedError<LibraryNewer>()("tavern/LibraryNewer", {
  version: Schema.Number,
  supported: Schema.Number,
}) {
  readonly code = "library-newer" as const
  override get message() {
    const { version, supported } = this
    return `library version ${version} is newer than supported ${supported}`
  }
}

export class Unreachable extends Schema.TaggedError<Unreachable>()("tavern/Unreachable", {
  url: Schema.String,
  cause: Schema.Defect({ excludeCause: true }),
}) {
  readonly code = "host-unreachable" as const
  override get message() {
    const { url, cause } = this
    return `nothing answers at ${url} (${cause instanceof Error ? cause.message : String(cause)})`
  }
}

export class HostSilent extends Schema.TaggedError<HostSilent>()("tavern/HostSilent", {
  pid: Schema.Number,
  file: Schema.String,
}) {
  readonly code = "host-silent" as const
  override get message() {
    const { pid, file } = this
    return `${file} is open in process ${pid}, which has not said where it listens`
  }
}

export class HostNotScripted extends Schema.TaggedError<HostNotScripted>()("tavern/HostNotScripted", {
  url: Schema.String,
}) {
  readonly code = "host-not-scripted" as const
  override get message() {
    const { url } = this
    return `MODEL=fake, but the tavern at ${url} runs a real model`
  }
}

export class Answered extends Schema.TaggedError<Answered>()("tavern/Answered", {
  status: Schema.Number,
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

export class Failed extends Schema.TaggedError<Failed>()("tavern/Failed", {
  code: ServerCode,
  message: Schema.String,
  pid: Schema.optional(Schema.Number),
  file: Schema.optional(Schema.String),
  port: Schema.optional(Schema.Number),
  version: Schema.optional(Schema.Number),
  supported: Schema.optional(Schema.Number),
  card: Schema.optional(Schema.String),
  need: Schema.optional(Schema.Number),
  free: Schema.optional(Schema.Number),
  platform: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
  latest: Schema.optional(Schema.String),
  answered: Schema.optional(Schema.String),
  status: Schema.optional(Schema.Number),
  requestId: Schema.optional(Schema.String),
  body: Schema.optional(Schema.String),
  attempts: Schema.optional(Schema.Number),
  model: Schema.optional(Schema.String),
  host: Schema.optional(Schema.String),
  errno: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
}) {}
