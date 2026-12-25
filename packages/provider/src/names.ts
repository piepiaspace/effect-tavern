// Model directory: models.dev's models.json reduced to display identity plus objective model metadata
// (reasoning, tools, vision, context/output limits) per `owner/model` key. The server's names.ts fetches and stores
// it, GET /models/names hands it to the client; user per-model overrides stay in `ModelEntry`.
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
export interface NameEntry extends ModelMeta {
  readonly name: string
  readonly family: string
}
export type Names = Readonly<Record<string, NameEntry>>
/** The table with its upstream version (short ETag hash from models.dev, empty when unknown). */
export interface NameTable {
  version: string
  names: Names
}
export interface Named extends ModelMeta {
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

/** Normalize the bare segment before suffix peeling: case, Bedrock ARN prefix/revision, MiniMax shorthand, `:20b` tag,
 *  and pure `-latest` / `:latest` aliases. Keeps dots intact so peeled tags read cleanly. */
const normalizeBase = (id: string): string => {
  let s = splitId(id).bare.toLowerCase()
  s = s.replace(BEDROCK_DOTTED, "").replace(BEDROCK_REVISION, "")
  if (s.startsWith("mm-")) s = `minimax-${s.slice(3)}`
  s = realignColonSize(s)
  return s.replace(/[-:]latest$/, "")
}

/** Map lookup key: fold version separators (`.`, `,`, `_`, Fireworks `p` between digits) and underscores to `-`. */
const keyOf = (s: string): string => s.replace(/(\d)[,._p](?=\d)/g, "$1-").replaceAll("_", "-")

const stripDate = (s: string): string => s.replace(/@.*$/, "").replace(DATE_SNAPSHOT, "")

/** Peel one trailing suffix (paren tag, colon tag, `@` revision, date snapshot, quantization, or relay tier/variant),
 *  returning the remaining stem and the stripped tag for display disambiguation. */
const peelOne = (s: string): { stem: string; tag: string } | null => {
  for (const p of PAREN_SUFFIXES) {
    if (s.endsWith(p)) {
      const stem = s.slice(0, -p.length).trimEnd()
      return stem ? { stem, tag: p.slice(1, -1) } : null
    }
  }
  const colon = s.lastIndexOf(":")
  if (colon > 0) {
    const tag = s.slice(colon + 1)
    return { stem: s.slice(0, colon), tag: tag === "latest" ? "" : tag }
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

/** Look up `stem` in the table, or after dropping 1–2 leading host/aggregator dash segments (`aihubmix-gpt-5.4`,
 *  `databricks-gemini-3-flash`, `zai-org-glm-4.5`), using the table itself as the oracle. */
const lookupStem = (m: Map<string, Named>, stem: string): Named | undefined => {
  const k = keyOf(stem)
  const direct = m.get(k)
  if (direct) return direct
  const segs = k.split("-")
  for (let n = 1; n <= 2 && n < segs.length; n++) {
    const hit = m.get(segs.slice(n).join("-"))
    if (hit) return hit
  }
  return undefined
}

const cache = new WeakMap<Names, Map<string, Named>>()
/** The table by normalized id, built once per table: exact keys first, then date-stripped aliases only where no exact
 *  key holds the name (`gpt-4o-2024-11-20` keeps its own entry, `claude-3.7-sonnet` falls to the dated one). */
const index = (names: Names) => {
  let map = cache.get(names)
  if (map) return map
  map = new Map()
  const entry = (k: string, v: NameEntry): Named => {
    const slash = k.indexOf("/")
    return {
      owner: slash >= 0 ? k.slice(0, slash) : "",
      name: v.name.replace(/ \(latest\)$/i, ""),
      family: v.family,
      ...(v.reasoning !== undefined && { reasoning: v.reasoning }),
      ...(v.tools !== undefined && { tools: v.tools }),
      ...(v.vision !== undefined && { vision: v.vision }),
      ...(v.context !== undefined && { context: v.context }),
      ...(v.output !== undefined && { output: v.output }),
    }
  }
  for (const [k, v] of Object.entries(names)) map.set(keyOf(normalizeBase(k)), entry(k, v))
  for (const [k, v] of Object.entries(names)) {
    const b = keyOf(stripDate(normalizeBase(k)))
    if (b && !map.has(b)) map.set(b, entry(k, v))
  }
  cache.set(names, map)
  return map
}

/** What a model id says, read once for every view: its bare name and path, who makes it, its display name, and the
 *  table's entry. */
export interface Identity {
  path: string
  bare: string
  /** the table's owner, else the path's last part, else the bare name's first word: what the lists group by */
  owner: string
  /** what the UI shows: the table's name (with any peeled variant/date tags in parens so sibling tiers stay distinct),
   *  else the bare id */
  displayName: string
  /** the table's entry, matched directly, after host reprefix stripping, or after fixpoint suffix peeling */
  known?: Named
}

export const identify = (names: Names, id: string): Identity => {
  const { path, bare } = splitId(id)
  const m = index(names)
  let stem = normalizeBase(id)
  const tags: string[] = []
  let known = lookupStem(m, stem)
  while (!known) {
    const peeled = peelOne(stem)
    if (!peeled) break
    stem = peeled.stem
    if (peeled.tag) tags.unshift(peeled.tag)
    known = lookupStem(m, stem)
  }
  const owner = known?.owner || (path ? splitId(path).bare : bare.split(/[-_]/)[0]).toLowerCase()
  const kept = known ? tags.filter((tag) => !known.name.toLowerCase().includes(tag.toLowerCase())) : []
  const displayName = known ? (kept.length > 0 ? `${known.name} (${kept.join(", ")})` : known.name) : bare
  return { path, bare, owner, displayName, ...(known && { known }) }
}
