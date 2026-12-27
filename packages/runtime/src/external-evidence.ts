// An outside result picked for a turn. Apart from external-mcp.ts so a prompt compiler takes the shape alone.
import { Schema } from "effect"
import { ExternalMcpId } from "./ids.ts"

/** An outside result as the Narrator reads it: the server and tool it came from, and its text, made fit for a model
 *  (catalog/untrusted.ts) and cut to its bound. It names any media by its URI. */
export const ExternalEvidence = Schema.Struct({ serverId: ExternalMcpId, tool: Schema.String, text: Schema.String })
export type ExternalEvidence = typeof ExternalEvidence.Type
