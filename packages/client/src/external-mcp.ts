// The external MCP servers (#371) as the client holds them: every write to a server's row, one lane a server, and the
// pure reads over it — a wire name said as a person knows it, the media a result left, what is mounted where. The panel
// (external-mcp-settings.tsx), the mounts (external-mcp-mounts.tsx) and the trace draw from here.
import type { ExternalMcpId, ExternalMcpPayload, ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { isMediaExt, MEDIA_FORMATS } from "@effect-tavern/runtime/src/media.ts"
import { EXECUTABLE_STAGES, type ExecutableStage, type PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { MessageTrace } from "@effect-tavern/runtime/src/trace.ts"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { pendingTable } from "./pending.ts"
import { req } from "./route.ts"

export const externalMcp = Atom.make<readonly ExternalMcpServer[]>([]).pipe(Atom.keepAlive)
let loaded = false
let loading: Promise<void> | null = null
export const fetchExternalMcp = async (): Promise<void> => {
  const run = (loading = req("GET /external-mcp").then((rows) => {
    loaded = true
    registry.set(externalMcp, rows)
  }))
  try {
    await run
  } finally {
    if (loading === run) loading = null
  }
}
/** Fetch once on demand when a surface that lists or names external tools opens; settings refreshes via `fetchExternalMcp`. */
export const ensureExternalMcp = (): Promise<void> =>
  loaded ? Promise.resolve() : (loading ?? fetchExternalMcp()).catch(() => {})

// ───────── Writes ─────────

const payloadOf = ({ id: _id, listing: _listing, problem: _problem, ...payload }: ExternalMcpServer) => payload
/** `payload` without its optional `key`. */
export const without = <K extends "secret" | "header" | "proxy" | "trusted" | "off">(
  payload: ExternalMcpPayload,
  ...keys: K[]
): ExternalMcpPayload => {
  const next = { ...payload }
  for (const key of keys) delete next[key]
  return next
}

/** Every control edits the whole declaration, picks still in flight included: a write also asks the server for its
 *  tools again, so its answer can be seconds away. */
const pending = pendingTable<ExternalMcpPayload>()
const asking = pendingTable<boolean>()
const shownServer = (server: ExternalMcpServer): ExternalMcpServer => {
  const edited = pending.shown(server.id, server)
  return edited === server
    ? server
    : {
        id: server.id,
        ...edited,
        ...(server.listing && { listing: server.listing }),
        ...(server.problem && { problem: server.problem }),
      }
}
/** The servers as their controls stand: what is held, under the edits still on their way. */
export const shownServers = Atom.make((get) => get(externalMcp).map(shownServer), { equals: Atom.sameItems })
/** The server is being asked for its tools. */
export const isAsking = (id: ExternalMcpId): boolean => asking.shown(id, false)

const heldServer = (id: ExternalMcpId) => registry.get(externalMcp).find((s) => s.id === id)
const keep = (server: ExternalMcpServer) =>
  registry.update(externalMcp, (all) =>
    all.some((s) => s.id === server.id) ? all.map((s) => (s.id === server.id ? server : s)) : [...all, server],
  )
const lanes = new Map<string, Promise<unknown>>()
const inLane = (id: ExternalMcpId, run: () => Promise<void>): Promise<void> => {
  const next = (lanes.get(id) ?? Promise.resolve()).catch(() => {}).then(run)
  lanes.set(id, next)
  return next
}
const put = async (id: ExternalMcpId, payload: ExternalMcpPayload) =>
  keep(await req("PUT /external-mcp/:id", { params: { id }, payload }))

/** The newest declaration asked of each server, until it has landed: a second edit in the same task builds on it before
 *  any signal shows it. */
const asked = new Map<string, ExternalMcpPayload>()
/** Resolves false when the write failed; the controls then show what the server keeps. */
export const editExternalMcp = (
  id: ExternalMcpId,
  edit: (p: ExternalMcpPayload) => ExternalMcpPayload,
): Promise<boolean> => {
  const server = heldServer(id)
  if (!server) return Promise.resolve(false)
  const next = { ...edit(asked.get(id) ?? payloadOf(server)) }
  asked.set(id, next)
  const write = () =>
    inLane(id, async () => {
      // a later declaration holds this edit too; a server removed meanwhile is not brought back
      if (asked.get(id) === next && heldServer(id)) await put(id, next)
    }).finally(() => {
      if (asked.get(id) === next) asked.delete(id)
    })
  return pending.ask(id, next, () => asking.ask(id, true, write).then((ok) => (ok ? undefined : Promise.reject())))
}
export const addExternalMcp = async (payload: ExternalMcpPayload): Promise<ExternalMcpId> => {
  const id = externalMcpId(payload.name, new Set(registry.get(externalMcp).map((s) => s.id)))
  await put(id, payload)
  return id
}
export const refreshExternalMcp = (id: ExternalMcpId): Promise<boolean> =>
  asking.ask(id, true, () =>
    inLane(id, async () => keep(await req("POST /external-mcp/:id/refresh", { params: { id } }))),
  )
export const removeExternalMcp = (id: ExternalMcpId): Promise<void> =>
  inLane(id, async () => registry.set(externalMcp, await req("DELETE /external-mcp/:id", { params: { id } })))

const ID_MAX = 24 // ids.ts ExternalMcpId
/** The server's id, which its tools' wire names carry: from its name where that has Latin letters or digits. */
export const externalMcpId = (name: string, taken: ReadonlySet<string>): ExternalMcpId => {
  const slug = (text: string) => text.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  const base = slug(slug(name.toLowerCase()).slice(0, ID_MAX)) || "mcp"
  for (let n = 1; ; n++) {
    const tail = n === 1 ? "" : `-${n}`
    const id = slug(base.slice(0, ID_MAX - tail.length)) + tail
    if (!taken.has(id)) return id as ExternalMcpId
  }
}

// What a field can say before it is sent; the server has the last word on both.
export const isServerUrl = (text: string): boolean => {
  if (!URL.canParse(text)) return false
  const url = new URL(text)
  return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.hash
}
export const isHeaderName = (name: string): boolean => {
  try {
    return new Headers([[name, "x"]]).has(name)
  } catch {
    return false
  }
}

// ───────── Tools ─────────

/** The count as the rows show it: `4 / 12`, nothing before the server has answered once. */
export const countText = ({ listing, off }: ExternalMcpServer): string | undefined =>
  listing && `${listing.tools.filter((x) => !off?.includes(x.name)).length} / ${listing.tools.length}`
export const withTools = (p: ExternalMcpPayload, tools: readonly string[], on: boolean): ExternalMcpPayload => {
  const kept = (p.off ?? []).filter((name) => !tools.includes(name))
  const off = on ? kept : [...kept, ...tools]
  return off.length ? { ...p, off } : without(p, "off")
}

const WIRE = /^mcp__([a-z0-9-]+)__(.+)$/
export const isExternalTool = (wire: string): boolean => WIRE.test(wire)
/** A name too long (over 64) or already taken comes cut to at most 55, then `_` and eight hex digits of a hash
 *  (runtime `foreignToolName`). */
const CUT = /^(.{1,55})_[0-9a-f]{8}$/
/** The listed tool a wire name stands for; none when it is gone, or when a cut name could be one of several. */
const toolOf = ({ id, listing }: ExternalMcpServer, wire: string) => {
  const rows = (listing?.tools ?? []).map((tool) => ({
    tool,
    base: `mcp__${id}__${tool.name.replace(/[^A-Za-z0-9_-]/g, "_")}`,
  }))
  const whole = rows.find((r) => r.base === wire)
  if (whole) return whole.tool
  const stem = CUT.exec(wire)?.[1]
  // of two alike the first keeps the whole name
  const cut = rows.filter(
    (r, i) => r.base.slice(0, 55) === stem && (r.base.length > 64 || rows.findIndex((x) => x.base === r.base) < i),
  )
  return cut.length === 1 ? cut[0].tool : undefined
}
/** A tool as a person knows it: its server's name and its title. One not known is said by its wire name. */
export const externalToolName = (wire: string): string | undefined => {
  const [, id, raw] = WIRE.exec(wire) ?? []
  if (!id) return undefined
  const server = externalMcp().find((s) => s.id === id)
  const tool = server && toolOf(server, wire)
  return `${server?.name ?? id} · ${tool ? tool.title?.trim() || tool.name : raw}`
}

/** The traces of the request's own messages: an external call's record stands on no message of it. */
export const requestTraces = (all: readonly MessageTrace[] | undefined): readonly MessageTrace[] | undefined => {
  const own = all?.filter((x) => !x.external)
  return own?.length ? own : undefined
}

// ───────── Media ─────────

export interface ExternalMedia {
  readonly url: string
  readonly kind: "image" | "audio"
}
const MEDIA = /\/__media\/[0-9a-f]{64}\.([a-z0-9]+)/g
const found = (value: unknown, into: Map<string, ExternalMedia>): void => {
  if (typeof value === "string") {
    for (const [url, ext] of value.matchAll(MEDIA)) {
      const kind = isMediaExt(ext) ? MEDIA_FORMATS[ext].kind : undefined
      if (kind === "image" || kind === "audio") into.set(url, { url, kind })
    }
  } else if (value !== null && typeof value === "object") for (const v of Object.values(value)) found(v, into)
}
/** The pictures and sounds an external tool's result names, each once. */
export const externalMedia = (wire: string, ...output: readonly unknown[]): readonly ExternalMedia[] => {
  if (!isExternalTool(wire)) return []
  const into = new Map<string, ExternalMedia>()
  for (const value of output) found(value, into)
  return [...into.values()]
}

// ───────── Mounts ─────────

/** A chat's mounts with one server put on or taken off; servers since removed leave the list. */
export const withChatMount = (
  mounts: readonly ExternalMcpId[] | undefined,
  id: ExternalMcpId,
  servers: readonly { readonly id: ExternalMcpId }[],
): ExternalMcpId[] | null => {
  const has = mounts?.includes(id)
  const next = servers.flatMap((s) => ((s.id === id ? !has : mounts?.includes(s.id)) ? [s.id] : []))
  return next.length ? next : null
}

/** The stages a story's mount reaches: every one when it names none; undefined when the server is not mounted. */
export const mountedStages = (
  policy: PipelinePolicy | null | undefined,
  id: ExternalMcpId,
): readonly ExecutableStage[] | undefined => {
  const mount = policy?.externalMcp?.find((m) => m.serverId === id)
  return mount && (mount.stages ?? EXECUTABLE_STAGES)
}
/** The policy with a server mounted on `stages` (on every stage for "all"), or taken off when none are left. */
export const withStoryMount = (
  policy: PipelinePolicy | null | undefined,
  id: ExternalMcpId,
  stages: readonly ExecutableStage[] | "all",
  servers: readonly { readonly id: ExternalMcpId }[],
): PipelinePolicy | null => {
  const { externalMcp: mounts = [], ...rest } = policy ?? {}
  const mount = stages === "all" ? { serverId: id } : stages.length ? { serverId: id, stages: [...stages] } : undefined
  const next = servers.flatMap((s) => {
    const row = s.id === id ? mount : mounts.find((m) => m.serverId === s.id)
    return row ? [row] : []
  })
  const out: PipelinePolicy = next.length ? { ...rest, externalMcp: next } : rest
  return Object.keys(out).length ? out : null
}
