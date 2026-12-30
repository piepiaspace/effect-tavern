import { Schema } from "effect"
import { UrlCode } from "./url.ts"

/** Why a model has no connection, for a client to word (`message` stays for the CLI and logs): a URL refused keeps
 *  url.ts's code. */
export const ConnectionCode = Schema.Union([
  Schema.Literals([
    "provider-missing",
    "provider-disabled",
    "provider-no-model",
    "provider-no-endpoint",
    "provider-no-key",
  ]),
  UrlCode,
])
export type ConnectionCode = typeof ConnectionCode.Type
export class ConnectionError extends Schema.TaggedError<ConnectionError>()("tavern/ConnectionError", {
  code: ConnectionCode,
  message: Schema.String,
}) {}

/** A work with no model to run on: the role and its work, when the caller knows which it asked for. */
export class NoModel extends Schema.TaggedError<NoModel>()("tavern/NoModel", {
  agent: Schema.optionalKey(Schema.String),
  work: Schema.optionalKey(Schema.String),
}) {
  readonly code = "no-model" as const
  override get message() {
    const { agent, work } = this
    if (agent === undefined || work === undefined) return "no model: pick one"
    return `no model for ${work} on ${agent}: pick one under Settings, Agents`
  }
}
