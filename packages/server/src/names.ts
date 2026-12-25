// The model-name table (provider names.ts): models.dev's models.json (~500 KB, keyed `owner/model`) reduced to
// {name, family}. names.json beside this file is the vendored baseline, bundled into the binary by the import, so a
// fresh install reads names without the network; `bun run names` re-fetches it by hand. The table in force is the newer
// of the baseline and the library's `names` row. `pull` asks models.dev with its ETag: a 200 replaces the row, a 304
// keeps the names and moves their time. It runs on start (`refresh`, where offline or any error keeps what is there)
// and when the player asks (POST /models/names).
import { outbound } from "./proxy-host.ts"
import type { Names, NameTable } from "@effect-tavern/provider/src/names.ts"
import baseline from "./names.json" with { type: "json" }
import type { Data } from "./data.ts"
import type { FetchedNames } from "./sqlite-names.ts"

const source = "https://models.dev/models.json"
type Table = FetchedNames

interface UpstreamModel {
  name?: unknown
  family?: unknown
  reasoning?: unknown
  tool_call?: unknown
  modalities?: { input?: unknown }
  limit?: { context?: unknown; output?: unknown }
}

const positiveInt = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined

const reduce = (all: Record<string, UpstreamModel>): Names =>
  Object.fromEntries(
    Object.entries(all)
      .filter(([, m]) => typeof m.name === "string")
      .map(([k, m]) => {
        const vision = Array.isArray(m.modalities?.input) && m.modalities.input.includes("image")
        const context = positiveInt(m.limit?.context)
        const output = positiveInt(m.limit?.output)
        return [
          k,
          {
            name: m.name as string,
            family: typeof m.family === "string" ? m.family : "",
            ...(typeof m.reasoning === "boolean" && { reasoning: m.reasoning }),
            ...(typeof m.tool_call === "boolean" && { tools: m.tool_call }),
            ...(vision && { vision: true }),
            ...(context !== undefined && { context }),
            ...(output !== undefined && { output }),
          },
        ]
      }),
  )
const fetchTable = async (
  etag: string | null,
  proxy?: string | false,
  fetch: typeof outbound = outbound,
): Promise<Table | undefined> => {
  const res = await fetch(
    source,
    {
      headers: etag ? { "if-none-match": etag } : {},
      signal: AbortSignal.timeout(20_000),
    },
    proxy,
  )
  if (res.status === 304) return undefined
  if (!res.ok) throw new Error(`${source}: ${res.status}`)
  return { at: Date.now(), etag: res.headers.get("etag"), names: reduce((await res.json()) as never) }
}

/** Short upstream version from models.dev's ETag (`W/"5d27b366..."` → `5d27b36`). */
export const versionOf = (etag: string | null): string =>
  (etag ?? "").replace(/^W\//i, "").replaceAll('"', "").slice(0, 7)

const current = (data: Data): Table => {
  const row = data.names.read()
  return row && row.at >= (baseline as Table).at ? row : baseline
}
/** The table in force. */
export const names = (data: Data): NameTable => {
  const { etag, names } = current(data)
  return { version: versionOf(etag), names }
}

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
