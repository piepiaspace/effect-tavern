// Model directory: models.dev's api.json reduced to one entry per `owner/model` key: display identity plus what the
// directory claims of the model. A claim is for reading, never for gating: a relay may serve anything under a name. The
// server's names.ts fetches and stores it, GET /models/names hands the client what its views show; user per-model
// overrides stay in `ModelEntry`.
export interface ModelMeta {
  /** Model supports internal reasoning / thinking. */
  readonly reasoning?: boolean
  /** Model supports native tool / function calling. */
  readonly tools?: boolean
  /** Model accepts image inputs (vision). */
  readonly vision?: boolean
  /** Context window ceiling in tokens. */
  readonly context?: number
  /** Max output tokens ceiling. */
  readonly output?: number
}
export type ReasoningOption =
  | { readonly type: "toggle" }
  | { readonly type: "budget_tokens" }
  | { readonly type: "effort"; readonly values: readonly string[] }
export interface NameEntry extends ModelMeta {
  readonly name: string
  readonly family: string
  /** Model supports schema-bound JSON output. */
  readonly structuredOutput?: boolean
  /** The reasoning controls the maker's own API takes. */
  readonly reasoningOptions?: readonly ReasoningOption[]
  /** List price, USD per million tokens. */
  readonly cost?: { readonly input?: number; readonly output?: number }
}
export type Names = Readonly<Record<string, NameEntry>>
/** The table with its upstream version (short ETag hash from models.dev, empty when unknown). */
export interface NameTable {
  version: string
  names: Names
}
export interface Named extends NameEntry {
  readonly owner: string
}
/** The one cut of a model id: `bare` is the model, `path` what a relay files it under (`z-ai` of `z-ai/glm-5.3`, empty
 *  without one). The id itself stays whole wherever it is stored or sent; only its name on screen is the bare one. */
export const splitId = (id: string): { path: string; bare: string } => {
  const at = id.lastIndexOf("/")
  return at < 0 || at === id.length - 1 ? { path: "", bare: id } : { path: id.slice(0, at), bare: id.slice(at + 1) }
}

const BEDROCK_VENDOR = "anthropic|amazon|meta|google|mistralai|cohere|openai|ai21|microsoft|nvidia"
const BEDROCK_DOTTED = new RegExp(
  `^(?:[a-z]+\\.)*(?:${BEDROCK_VENDOR}|deepseek|minimax|mistral|moonshot|moonshotai|qwen|writer|xai|zai)\\.`,
)
const BEDROCK_REVISION = /(?:[-_]v?\d+)?:\d+$/
const COLON_SIZE_TAG = /^(?:\d+(?:[.x]\d+)*b(?:$|[-.])|q\d|iq\d|fp16|bf16|f16)/
const DATE_SNAPSHOT =
  /-20\d{2}-(?:0[1-9]|1[0-2])-(?:[0-2]\d|3[01])$|-20\d{2}(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])$|-2\d(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])$|-(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01])$|-2\d(?:0[1-9]|1[0-2])$/
const PAREN_SUFFIXES = ["(thinking)", "(preview)", "(free)", "(beta)"] as const
const QUANT_SUFFIXES = ["-fp16", "-bf16", "-gguf", "-gptq", "-int4", "-int8", "-fp8", "-awq"] as const
// Longest first so `-ultrafast` beats `-fast`, `-nothinking` beats `-thinking`, `-no-think` beats `-think`.
// `-medium` is intentionally absent: it is a real model tier (`mistral-medium`).
const VARIANT_SUFFIXES = [
  "-nothinking",
  "-ultrafast",
  "-reasoning",
  "-thinking",
  "-no-think",
  "-classic",
  "-minimal",
  "-nothink",
  "-huoshan",
  "-reverse",
  "-aliyun",
  "-online",
  "-search",
  "-ssvip",
  "-think",
  "-fast",
  "-free",
  "-high",
  "-low",
  "-tee",
  "-cc",
  "-fw",
  "-di",
  "-t",
] as const
const PROTECTED_COMPOUND = ["non", "no", "pre", "anti", "post"] as const

/** Realign OCI/Ollama-style colon size/quant tags (`gpt-oss:20b` → `gpt-oss-20b`), leaving word tags (`:free`) alone. */
const realignColonSize = (s: string): string => {
  const at = s.lastIndexOf(":")
  return at > 0 && COLON_SIZE_TAG.test(s.slice(at + 1)) ? `${s.slice(0, at)}-${s.slice(at + 1)}` : s
}

/** Normalize the bare segment before suffix peeling: case, Bedrock ARN prefix/revision, MiniMax shorthand and `:20b` tag.
 *  Keeps dots intact so peeled tags read cleanly. */
const normalizeBase = (id: string): string => {
  let s = splitId(id).bare.toLowerCase()
  s = s.replace(BEDROCK_DOTTED, "").replace(BEDROCK_REVISION, "")
  if (s.startsWith("mm-")) s = `minimax-${s.slice(3)}`
  return realignColonSize(s)
}

/** Map lookup key: fold version separators (`.`, `,`, `_`, Fireworks `p` between digits) and underscores to `-`. */
const keyOf = (s: string): string => s.replace(/(\d)[,._p](?=\d)/g, "$1-").replaceAll("_", "-")

const LATEST = /[-:]latest$/
const nameOf = (key: string): string => keyOf(normalizeBase(key))
const stripDate = (s: string): string => s.replace(LATEST, "").replace(/@.*$/, "").replace(DATE_SNAPSHOT, "")

/** Peel one trailing suffix (pure `latest` alias, paren tag, colon tag, `@` revision, date snapshot, quantization, or relay tier/variant),
 *  returning the remaining stem and the stripped tag for display disambiguation. */
const peelOne = (s: string): { stem: string; tag: string } | null => {
  if (LATEST.test(s)) return { stem: s.replace(LATEST, ""), tag: "" }
  for (const p of PAREN_SUFFIXES) {
    if (s.endsWith(p)) {
      const stem = s.slice(0, -p.length).trimEnd()
      return stem ? { stem, tag: p.slice(1, -1) } : null
    }
  }
  const colon = s.lastIndexOf(":")
  if (colon > 0) {
    return { stem: s.slice(0, colon), tag: s.slice(colon + 1) }
  }
  const at = s.lastIndexOf("@")
  if (at > 0) return { stem: s.slice(0, at), tag: s.slice(at + 1) }
  const dateMatch = DATE_SNAPSHOT.exec(s)
  if (dateMatch && dateMatch.index > 0) {
    return { stem: s.slice(0, dateMatch.index), tag: dateMatch[0].slice(1) }
  }
  for (const q of QUANT_SUFFIXES) {
    if (s.endsWith(q) && s.length > q.length) {
      return { stem: s.slice(0, -q.length), tag: q.slice(1) }
    }
  }
  for (const v of VARIANT_SUFFIXES) {
    if (s.endsWith(v) && s.length > v.length) {
      const stem = s.slice(0, -v.length)
      if (PROTECTED_COMPOUND.some((p) => stem === p || stem.endsWith(`-${p}`))) continue
      return { stem, tag: v.slice(1) }
    }
  }
  return null
}

/** Who makes a family (its first word), where the maker goes by another name than the family does. */
const MAKERS: Readonly<Record<string, string>> = {
  claude: "anthropic",
  codestral: "mistral",
  command: "cohere",
  devstral: "mistral",
  ernie: "baidu",
  flux: "black-forest-labs",
  gemini: "google",
  gemma: "google",
  glm: "zhipuai",
  glmv: "zhipuai",
  gpt: "openai",
  granite: "ibm",
  grok: "xai",
  hy: "tencent",
  kimi: "moonshotai",
  llama: "meta",
  mimo: "xiaomi",
  ministral: "mistral",
  nemotron: "nvidia",
  nova: "amazon",
  o: "openai",
  phi: "microsoft",
  qwen: "alibaba",
  seed: "bytedance-seed",
  step: "stepfun",
  text: "openai",
  voxtral: "mistral",
  whisper: "openai",
}

interface Hit {
  readonly key: string
  readonly known: Named
}
/** How near an entry's owner is to the maker of its family: the maker, a storefront of its name, anyone else. */
const distance = ({ key, known }: Hit): number => {
  const family = /^[a-z]+/.exec(known.family.toLowerCase() || nameOf(key))?.[0]
  if (!family) return 2
  const maker = Object.hasOwn(MAKERS, family) ? MAKERS[family] : family
  const owner = known.owner.toLowerCase()
  return owner === maker ? 0 : owner.startsWith(maker) || owner.startsWith(family) ? 1 : 2
}
/** The one entry a name shared by several means, whatever order the table lists them in: its maker's, and of one
 *  owner's the plainest key, then the latest snapshot. Owners nothing tells apart (every router's `auto`) leave it
 *  unsettled. */
const settle = (hits: readonly Hit[]): Hit | undefined => {
  if (hits.length === 1) return hits[0]
  const nearest = Math.min(...hits.map(distance))
  const near = hits.filter((h) => distance(h) === nearest)
  const owners = new Set(near.map((h) => h.known.owner.toLowerCase()))
  if (owners.size > 1) return undefined
  return near.reduce((a, b) => ((b.key.length - a.key.length || (b.key > a.key ? -1 : 1)) < 0 ? b : a))
}

/** Entries by normalized `owner/model`, and by the model alone; `undefined` holds a name its owners leave unsettled. */
interface Index {
  readonly owned: ReadonlyMap<string, Hit | undefined>
  readonly bare: ReadonlyMap<string, Hit | undefined>
}
/** The last word of a path, as owners are compared. */
const ownerOf = (path: string): string => splitId(path).bare.toLowerCase()

const cache = new WeakMap<Names, Index>()
/** The table by normalized id, built once per table: exact keys first, then aliases without date or `latest` where no
 *  exact key of as near an owner holds the name (`gpt-4o-2024-11-20` keeps its own entry, `claude-3.7-sonnet` falls to
 *  the dated one). */
const index = (names: Names): Index => {
  const had = cache.get(names)
  if (had) return had
  const rows = Object.entries(names).map(([key, v]) => {
    const owner = splitId(splitId(key).path).bare
    const hit: Hit = { key, known: { ...v, owner, name: v.name.replace(/ \(latest\)$/i, "") } }
    const base = normalizeBase(key)
    return { hit, owner: owner.toLowerCase(), exact: keyOf(base), alias: keyOf(stripDate(base)) }
  })
  const by = (name: (row: (typeof rows)[number], stem: string) => string) => {
    const map = new Map<string, Hit | undefined>()
    for (const stem of ["exact", "alias"] as const) {
      const groups = new Map<string, Hit[]>()
      for (const row of rows) {
        const k = row[stem] && name(row, row[stem])
        if (!k) continue
        const group = groups.get(k)
        if (group) group.push(row.hit)
        else groups.set(k, [row.hit])
      }
      for (const [k, hits] of groups) {
        const had = map.get(k)
        const hit = settle(hits)
        if (!map.has(k) || (hit && (!had || distance(hit) < distance(had)))) map.set(k, hit)
      }
    }
    return map
  }
  const built = { owned: by((row, stem) => `${row.owner}/${stem}`), bare: by((_, stem) => stem) }
  cache.set(names, built)
  return built
}

/** Look up `stem` under the owner the id names (an alias there yields to a nearer owner's entry), then alone, then after
 *  dropping 1–2 leading host/aggregator dash segments (`aihubmix-gpt-5.4`, `databricks-gemini-3-flash`,
 *  `zai-org-glm-4.5`), using the table as the oracle. A lone word left over (`fast`, `auto`) is a tier, not a model. */
const lookupStem = ({ owned, bare }: Index, owner: string, stem: string): Hit | undefined => {
  const k = keyOf(stem)
  const own = owned.get(`${owner}/${k}`)
  const alone = bare.get(k)
  if (own && (!alone || nameOf(own.key) === k || distance(own) <= distance(alone))) return own
  if (bare.has(k)) return alone
  const segs = k.split("-")
  for (let n = 1; n <= 2 && n < segs.length; n++) {
    const rest = segs.slice(n).join("-")
    const hit = /[-\d]/.test(rest) ? bare.get(rest) : undefined
    if (hit) return hit
  }
  return undefined
}

/** What a model id says, read once for every view: its bare name and path, who makes it, its display name, and the
 *  table's entry. */
export interface Identity {
  path: string
  bare: string
  /** who makes it by the table, else the path's last part, else the bare name's first word: what the lists group by */
  owner: string
  /** what the UI shows: the table's name (with any peeled variant/date tags in parens so sibling tiers stay distinct),
   *  else the bare id */
  displayName: string
  /** the table's entry, matched directly, after host reprefix stripping, or after fixpoint suffix peeling */
  known?: Named
  /** the table's own key for `known` */
  readonly matchedId?: string
}

export const identify = (names: Names, id: string): Identity => {
  const { path, bare } = splitId(id)
  const ix = index(names)
  const filed = ownerOf(path)
  let stem = normalizeBase(id)
  const tags: string[] = []
  let hit = lookupStem(ix, filed, stem)
  while (!hit) {
    const peeled = peelOne(stem)
    if (!peeled) break
    stem = peeled.stem
    if (peeled.tag) tags.unshift(peeled.tag)
    hit = lookupStem(ix, filed, stem)
  }
  if (!hit) return { path, bare, owner: filed || bare.split(/[-_]/)[0].toLowerCase(), displayName: bare }
  const { key, known } = hit
  // a host's own entry for another's model (`azure/gpt-5`) still groups under who makes it
  const maker = ix.bare.get(nameOf(key)) ?? hit
  const kept = tags.filter((tag) => !known.name.toLowerCase().includes(tag.toLowerCase()))
  return {
    path,
    bare,
    owner: maker.known.owner || filed || bare.split(/[-_]/)[0].toLowerCase(),
    displayName: kept.length > 0 ? `${known.name} (${kept.join(", ")})` : known.name,
    known,
    matchedId: key,
  }
}
