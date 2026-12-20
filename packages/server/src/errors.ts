import { Schema } from "effect"
import { CheckpointConflict, CheckpointStanding } from "@effect-tavern/runtime/src/storage.ts"
import { ServerCode } from "./term/codes.ts"

const Str = Schema.String
const Num = Schema.Number
const OptStr = Schema.optional(Str)
const OptNum = Schema.optional(Num)
const Defect = Schema.Defect({ excludeCause: true })

export class InvalidRequest extends Schema.TaggedError<InvalidRequest>()("tavern/InvalidRequest", {
  message: Str,
  cause: Schema.optional(Defect),
}) {}

const CardDiagnostic = Schema.Struct({
  level: Schema.Literals(["error", "warn"]),
  rule: Str,
  path: Str,
  message: Str,
})
export type CardDiagnostic = typeof CardDiagnostic.Type

export class Refused extends Schema.TaggedError<Refused>()("tavern/Refused", {
  code: Schema.Literals([
    "cannot-reuse-story",
    "no-card",
    "card-exists",
    "card-invalid",
    "card-changed",
    "media-missing",
    "no-depot",
    "depot-unreadable",
    "depot-is-card",
    "link-unreadable",
    "too-large",
  ]),
  message: Str,
  status: OptNum,
  limit: OptNum,
  diagnostics: Schema.optional(Schema.Array(CardDiagnostic)),
}) {}

export class PreviewError extends Schema.TaggedError<PreviewError>()("tavern/PreviewError", {
  status: Schema.Literals([400, 404]),
  message: Str,
  code: OptStr,
}) {}

/** A free chat, or a node of one, the request names that the library does not hold: a 404 on the wire. */
export class NoChat extends Schema.TaggedError<NoChat>()("tavern/NoChat", { message: Schema.String }) {
  readonly code = "not-found" as const
}

/** A story the request names that the library does not hold: a 404 on the wire. */
export class NoStory extends Schema.TaggedError<NoStory>()("tavern/NoStory", { id: Num }) {
  readonly code = "not-found" as const
  override get message() {
    return `no story ${this.id}`
  }
}

export class MissingPack extends Schema.TaggedError<MissingPack>()("tavern/MissingPack", { id: Str }) {
  override get message() {
    return "no pack " + this.id
  }
}

export class CheckpointRefused extends Schema.TaggedError<CheckpointRefused>()("tavern/CheckpointRefused", {
  detail: Schema.Union([
    Schema.Struct({ code: Schema.Literal("no-checkpoint") }),
    Schema.Struct({ code: Schema.Literal("checkpoint-conflict"), conflict: CheckpointConflict }),
    Schema.Struct({
      code: Schema.Literal("checkpoint-changed"),
      standing: CheckpointStanding,
      rev: Schema.optionalKey(Str),
    }),
  ]),
}) {
  override get message() {
    return this.detail.code
  }
}

/** A library another live process holds (its pid in the lock): what data.ts `open` refuses with, by a code the terminal
 *  words (term/explain.ts). */
export class LibraryHeld extends Schema.TaggedError<LibraryHeld>()("tavern/LibraryHeld", { file: Str, pid: Num }) {
  readonly code = "library-held" as const
  override get message() {
    return `${this.file} is open in process ${this.pid}, a running tavern: pass --server <its address> to use it, or --data <another directory>`
  }
}

export class LibraryNewer extends Schema.TaggedError<LibraryNewer>()("tavern/LibraryNewer", {
  version: Num,
  supported: Num,
}) {
  readonly code = "library-newer" as const
  override get message() {
    return `library version ${this.version} is newer than supported ${this.supported}`
  }
}

export class LibraryOlder extends Schema.TaggedError<LibraryOlder>()("tavern/LibraryOlder", {
  version: Num,
  supported: Num,
  file: OptStr,
}) {
  readonly code = "library-older" as const
  override get message() {
    return `library version ${this.version} is older than minimum supported ${this.supported}`
  }
}

export class Unreachable extends Schema.TaggedError<Unreachable>()("tavern/Unreachable", { url: Str, cause: Defect }) {
  readonly code = "host-unreachable" as const
  override get message() {
    return `nothing answers at ${this.url} (${this.cause instanceof Error ? this.cause.message : String(this.cause)})`
  }
}

export class HostSilent extends Schema.TaggedError<HostSilent>()("tavern/HostSilent", { pid: Num, file: Str }) {
  readonly code = "host-silent" as const
  override get message() {
    return `${this.file} is open in process ${this.pid}, which has not said where it listens`
  }
}

export class HostNotScripted extends Schema.TaggedError<HostNotScripted>()("tavern/HostNotScripted", { url: Str }) {
  readonly code = "host-not-scripted" as const
  override get message() {
    return `MODEL=fake, but the tavern at ${this.url} runs a real model`
  }
}

export class Answered extends Schema.TaggedError<Answered>()("tavern/Answered", {
  status: Num,
  message: Str,
  code: OptStr,
  /** The name a `host-refused` answer refused. */
  host: OptStr,
  /** Where the story stands, on a `stale-revision` refusal. */
  revision: OptStr,
}) {}

export class Failed extends Schema.TaggedError<Failed>()("tavern/Failed", {
  code: ServerCode,
  message: Str,
  pid: OptNum,
  file: OptStr,
  port: OptNum,
  version: OptNum,
  supported: OptNum,
  card: OptStr,
  need: OptNum,
  free: OptNum,
  platform: OptStr,
  channel: OptStr,
  latest: OptStr,
  answered: OptStr,
  status: OptNum,
  requestId: OptStr,
  body: OptStr,
  attempts: OptNum,
  model: OptStr,
  host: OptStr,
  errno: OptStr,
  cause: Schema.optional(Defect),
}) {}
