// When a write to an external MCP server's row reaches the server itself: the one rule the host acts on (server
// external-mcp.ts) and the client says "connecting" by. It imports types alone, so the client takes it without the schemas.
import type { ExternalMcpServer } from "./external-mcp.ts"

export type Endpoint = Pick<ExternalMcpServer, "id" | "url" | "secret" | "header" | "proxy">
/** What a connection is made of; the name, the trust and the tools switched off are not. */
export const endpointKey = ({ id, url, secret, header, proxy }: Endpoint): string =>
  JSON.stringify({ id, url, secret, header, proxy })
/** The server is asked for its tools only at another endpoint, or when it has not answered for this one yet. */
export const asksForTools = (old: ExternalMcpServer | undefined, next: Endpoint): boolean =>
  !old || endpointKey(old) !== endpointKey(next) || (old.listing === undefined && old.problem === undefined)
