// What the settings page reads as it opens (wire.ts `fetchSettings`, theme-wire.ts), answered with what the client
// already holds: a fixture on a stand-in server can open it and find nothing moved under it.
import { registry } from "../src/atom.ts"
import {
  agents,
  budget,
  cards,
  decision,
  defaultProxy,
  depots,
  hats,
  locals,
  nameTable,
  packs,
  providers,
  secrets,
} from "../src/library.ts"
import { externalMcp } from "../src/external-mcp.ts"
import { appearance } from "../src/theme-engine.ts"

const reads: Record<string, () => unknown> = {
  "/api/providers": () => registry.get(providers),
  "/api/secrets": () => registry.get(secrets),
  "/api/agents": () => registry.get(agents),
  "/api/budget": () => registry.get(budget),
  "/api/decision": () => registry.get(decision),
  "/api/network/proxy": () => registry.get(defaultProxy),
  "/api/hats": () => registry.get(hats),
  "/api/packs": () => registry.get(packs),
  "/api/cards": () => registry.get(cards),
  "/api/locals": () => registry.get(locals),
  "/api/external-mcp": () => registry.get(externalMcp),
  "/api/depots": () => registry.get(depots),
  "/api/models/names": () => registry.get(nameTable),
  "/api/appearance": () => registry.get(appearance),
  "/api/storage": () => ({
    dbBytes: 65_536,
    freeBytes: 2 * 1024 * 1024,
    attachmentBytes: 8 * 1024,
    attachmentCount: 2,
    mediaBytes: 4 * 1024,
    oldLargeAttachmentBytes: 3 * 1024,
    oldLargeAttachmentCount: 1,
  }),
}
/** The answer to a GET of `url` when the settings page asks it, undefined for any other. */
export const settingsRead = (url: string): Response | undefined => {
  const read = reads[url]
  return read && Response.json(read())
}
