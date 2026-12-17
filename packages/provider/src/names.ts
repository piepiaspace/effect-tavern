// Model names: models.dev's models.json reduced to a display name and a family per `owner/model` key (the server's
// names.ts fetches and stores it, GET /models/names hands it to the client). Pricing, limits and capabilities are not
// read; the owner's per-model settings stay in `ModelEntry`.
export type Names = Readonly<Record<string, { name: string; family: string }>>
/** The table with when models.dev last answered for it (epoch ms), changed or not. */
export interface NameTable {
  at: number
  names: Names
}
export interface Named {
  owner: string
  name: string
  family: string
}
/** The one cut of a model id: `bare` is the model, `path` what a relay files it under (`z-ai` of `z-ai/glm-5.3`, empty
 *  without one). The id itself stays whole wherever it is stored or sent; only its name on screen is the bare one. */
export const splitId = (id: string): { path: string; bare: string } => {
  const at = id.lastIndexOf("/")
  return at < 0 || at === id.length - 1 ? { path: "", bare: id } : { path: id.slice(0, at), bare: id.slice(at + 1) }
}
/** An id's bare name, normalized the way relays vary it: case, `:tag` suffixes (an `:8b` size kept), a `-latest` tail,
 *  `3.7` for `3-7`, `_` for `-`. */
const clean = (s: string) =>
  splitId(s)
    .bare.toLowerCase()
    .replace(/:(\d+b)\b/, "-$1")
    .replace(/:.*$/, "")
    .replace(/-latest$/, "")
    .replace(/(\d)\.(\d)/g, "$1-$2")
    .replaceAll("_", "-")
const stripDate = (s: string) => s.replace(/-(?:20\d{6}|\d{4}-\d{2}-\d{2})$/, "")
const cache = new WeakMap<Names, Map<string, Named>>()
/** The table by normalized id, built once per table: exact keys first, then date-stripped aliases only where no exact
 *  key holds the name (`gpt-4o-2024-11-20` keeps its own entry, `claude-3.7-sonnet` falls to the dated one). */
const index = (names: Names) => {
  let map = cache.get(names)
  if (map) return map
  map = new Map()
  const entry = (k: string, v: { name: string; family: string }): Named => ({
    owner: k.slice(0, k.indexOf("/")),
    name: v.name.replace(/ \(latest\)$/i, ""),
    family: v.family,
  })
  for (const [k, v] of Object.entries(names)) map.set(clean(k), entry(k, v))
  for (const [k, v] of Object.entries(names)) {
    const b = stripDate(clean(k))
    if (!map.has(b)) map.set(b, entry(k, v))
  }
  cache.set(names, map)
  return map
}
/** What a model id says, read once for every view: its bare name and path, who makes it, and the table's entry. */
export interface Identity {
  path: string
  bare: string
  /** the table's owner, else the path's last part, else the bare name's first word: what the lists group by */
  owner: string
  /** the table's entry, by the normalized bare name (`muse-spark-1.1`, `meta/muse-spark-1.1` and
   *  `deepseek-ai/DeepSeek-V3` all hit), then without a date tail */
  known?: Named
}
export const identify = (names: Names, id: string): Identity => {
  const { path, bare } = splitId(id)
  const m = index(names)
  const c = clean(id)
  const known = m.get(c) ?? m.get(stripDate(c))
  const owner = known?.owner ?? (path ? splitId(path).bare : bare.split(/[-_]/)[0]).toLowerCase()
  return { path, bare, owner, ...(known && { known }) }
}
