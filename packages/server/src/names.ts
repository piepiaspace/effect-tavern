// The model directory (provider names.ts): models.dev's api.json, every provider's own listing, reduced to one entry per
// `owner/model`. names.json beside this file is the vendored baseline, bundled into the binary by the import, so a
// fresh install reads names without the network; `bun run names` re-fetches it by hand. The table in force is the newer
// of the baseline and the library's `names` row. `pull` asks models.dev with its ETag: a 200 replaces the row, a 304
// keeps the names and moves their time. It runs on start (`refresh`, where offline or any error keeps what is there)
// and when the player asks (POST /models/names). The browser is handed `clientNames` of it.
import { Record, Struct } from "effect"
import { outbound } from "./proxy-host.ts"
import type { NameEntry, Names, NameTable, ReasoningOption } from "@effect-tavern/provider/src/names.ts"
import baseline from "./names.json" with { type: "json" }
import type { Data } from "./data.ts"
import type { FetchedNames } from "./sqlite-names.ts"

const source = "https://models.dev/api.json"
/** Before every stored ETag: a row without it was reduced from another listing, and neither its names nor its ETag hold
 *  for this one. */
const SOURCE_TAG = "api:"
type Table = FetchedNames

interface UpstreamModel {
  name?: unknown
  family?: unknown
  canonical_model_id?: unknown
  reasoning?: unknown
  reasoning_options?: unknown
  tool_call?: unknown
  structured_output?: unknown
  modalities?: { input?: unknown }
  limit?: { context?: unknown; output?: unknown }
  cost?: { input?: unknown; output?: unknown }
}
type Upstream = Record<string, { models?: Record<string, UpstreamModel> }>

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
const price = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined

const reasoningOptions = (all: unknown): ReasoningOption[] =>
  (Array.isArray(all) ? all : []).flatMap((o: { type?: unknown; values?: unknown } | null): ReasoningOption[] => {
    if (o?.type === "toggle" || o?.type === "budget_tokens") return [{ type: o.type }]
    if (o?.type !== "effort" || !Array.isArray(o.values)) return []
    const values = o.values.filter((v) => typeof v === "string")
    return values.length ? [{ type: "effort", values }] : []
  })

const entryOf = (m: UpstreamModel, priced: boolean): NameEntry => {
  const context = positiveInt(m.limit?.context)
  const output = positiveInt(m.limit?.output)
  const options = reasoningOptions(m.reasoning_options)
  const cost = { input: price(m.cost?.input), output: price(m.cost?.output) }
  return {
    name: m.name as string,
    family: typeof m.family === "string" ? m.family : "",
    ...(typeof m.reasoning === "boolean" && { reasoning: m.reasoning }),
    ...(options.length > 0 && { reasoningOptions: options }),
    ...(typeof m.tool_call === "boolean" && { tools: m.tool_call }),
    ...(typeof m.structured_output === "boolean" && { structuredOutput: m.structured_output }),
    ...(Array.isArray(m.modalities?.input) && { vision: m.modalities.input.includes("image") }),
    ...(context !== undefined && { context }),
    ...(output !== undefined && { output }),
    ...(priced &&
      (cost.input !== undefined || cost.output !== undefined) && {
        cost: {
          ...(cost.input !== undefined && { input: cost.input }),
          ...(cost.output !== undefined && { output: cost.output }),
        },
      }),
  }
}

/** Every listing of a model under its one key, whole from a single record: the maker's own listing first, then one that
 *  calls it by its canonical id, then the first by provider and id. A maker's other API names for it are keys too. */
const reduce = (all: Upstream): Names => {
  const won = new Map<string, { rank: string; entry: NameEntry }>()
  for (const [provider, { models }] of Object.entries(all))
    for (const [id, m] of Object.entries(models ?? {})) {
      if (typeof m.name !== "string") continue
      const canonical =
        typeof m.canonical_model_id === "string" && m.canonical_model_id.includes("/")
          ? m.canonical_model_id
          : undefined
      const filed = id.includes("/") ? id : `${provider}/${id}`
      const key = canonical ?? filed
      const owner = key.slice(0, key.indexOf("/"))
      const bare = key.slice(owner.length + 1)
      const first = provider === owner
      const rank = JSON.stringify([first ? 0 : 1, id === bare || id === key ? 0 : 1, provider, id])
      // another maker's model at this provider's price says nothing of what the model costs
      const entry = entryOf(m, first || canonical === undefined || canonical.startsWith(`${provider}/`))
      for (const k of first && filed !== key ? [key, filed] : [key]) {
        const had = won.get(k)
        if (!had || rank < had.rank) won.set(k, { rank, entry })
      }
    }
  return Object.fromEntries([...won].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, { entry }]) => [k, entry]))
}
/** models.dev's own ETag, out of a stored one. */
const upstreamTag = (etag: string | null): string => (etag ?? "").replace(SOURCE_TAG, "")

const fetchTable = async (
  etag: string | null,
  proxy?: string | false,
  fetch: typeof outbound = outbound,
): Promise<Table | undefined> => {
  const known = upstreamTag(etag)
  const res = await fetch(
    source,
    {
      headers: known ? { "if-none-match": known } : {},
      signal: AbortSignal.timeout(20_000),
    },
    proxy,
  )
  if (res.status === 304) return undefined
  if (!res.ok) throw new Error(`${source}: ${res.status}`)
  const names = reduce((await res.json()) as Upstream)
  if (!Object.keys(names).length) throw new Error(`${source}: no models in the answer`)
  return { at: Date.now(), etag: SOURCE_TAG + (res.headers.get("etag") ?? ""), names }
}

/** Short upstream version from models.dev's ETag (`W/"5d27b366..."` → `5d27b36`). */
export const versionOf = (etag: string | null): string =>
  upstreamTag(etag).replace(/^W\//i, "").replaceAll('"', "").slice(0, 7)

const current = (data: Data): Table => {
  const row = data.names.read()
  return row?.etag?.startsWith(SOURCE_TAG) && row.at >= (baseline as Table).at ? row : (baseline as Table)
}
/** The table in force. */
export const names = (data: Data): NameTable => {
  const { etag, names } = current(data)
  return { version: versionOf(etag), names }
}

/** The table as the browser is handed it: what its views show, without the claims only an agent reads. */
export const clientNames = ({ version, names }: NameTable): NameTable => ({
  version,
  names: Record.map(names, Struct.omit(["cost", "structuredOutput", "reasoningOptions"])),
})

/** Reader for the model-name table cached per `data.configVersion()`, reloading immediately after any write. */
export const cachedNames = (data: Data): (() => NameTable) => {
  let cache: { version: number; value: NameTable } | undefined
  return () => {
    const version = data.configVersion()
    if (cache && cache.version === version) return cache.value
    const value = names(data)
    cache = { version, value }
    return value
  }
}

/** Brings the table up to models.dev's and answers it; throws when models.dev cannot be read, the table untouched. */
export const pull = async (data: Data, fetch?: typeof outbound): Promise<NameTable> => {
  const had = current(data)
  const got = await fetchTable(had.etag, data.network.read() ?? undefined, fetch)
  data.names.write(got ?? { ...had, at: Date.now() })
  return names(data)
}

/** In the background, never awaited by startup. */
export const refresh = async (data: Data) => {
  try {
    await pull(data)
  } catch (e) {
    console.debug(`model names not refreshed: ${e instanceof Error ? e.message : String(e)}`)
  }
}

if (import.meta.main) {
  const t = (await fetchTable(null))!
  await Bun.write(new URL("names.json", import.meta.url), JSON.stringify(t) + "\n")
  console.log(`${Object.keys(t.names).length} names, etag ${t.etag}`)
}
