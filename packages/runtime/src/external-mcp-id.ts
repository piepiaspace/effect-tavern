import { Schema } from "effect"

/** A server's id: lowercase letters and digits in hyphen-joined runs, at most 24 characters. Its tools' wire names
 *  carry it (`mcp__<id>__<tool>`), so it holds no `_`. */
export const ExternalMcpId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  Schema.isMaxLength(24),
).pipe(Schema.brand("ExternalMcpId"))
export type ExternalMcpId = typeof ExternalMcpId.Type
