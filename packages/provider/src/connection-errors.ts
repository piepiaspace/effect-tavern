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

export class NoModel extends Schema.TaggedError<NoModel>()("tavern/NoModel", {}) {
  readonly code = "no-model" as const
  override get message() {
    return "no model: pick a default model in settings"
  }
}
