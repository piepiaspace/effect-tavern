// What each upstream takes, checked on the JSON a request really carried (wire-lab.ts runs it over every request its mock
// received). aimock's strict mode already refuses what its vendors refuse of thinking (a signature it never issued, a
// changed block, a prefix that moved); this holds the rest: roles, breakpoints, ids, pairing, and nothing of one vendor's
// in another's body.
import type { Format } from "@effect-tavern/provider/src/url.ts"

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v)
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])
const text = (v: unknown): string => (typeof v === "string" ? v : "")

export interface Sent {
  readonly format: Format
  readonly body: unknown
  /** The request is one of a conversation's own (not a title's, or another one-shot's). */
  readonly session: boolean
}

/** Keys only the harness or another vendor's wire knows. A tool's schema and arguments are the tool's own, not read. */
const FOREIGN: Record<Format, readonly string[]> = {
  anthropic: ["thoughtSignature", "thought_signature", "reasoning_content", "prompt_cache_key"],
  "openai-compatible": [
    "signature",
    "thoughtSignature",
    "thinking",
    "redacted_thinking",
    "cache_control",
    "cacheControl",
  ],
  gemini: ["signature", "thinking", "redacted_thinking", "reasoning_content", "prompt_cache_key"],
}
const INTERNAL = ["tavern", "zone", "providerOptions", "providerMetadata", "promptCacheKey", "origin", "sourceContent"]
const OWN = new Set(["input", "input_schema", "parameters", "parametersJsonSchema", "args", "response", "json_schema"])

const foreignKeys = (format: Format, body: Obj): string[] => {
  const banned = new Set([...FOREIGN[format], ...INTERNAL])
  const found: string[] = []
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${path}[${i}]`))
    if (!isObj(v)) return
    for (const [key, x] of Object.entries(v)) {
      const at = path ? `${path}.${key}` : key
      if (banned.has(key)) found.push(`${at} does not belong on the ${format} wire`)
      else if (!OWN.has(key)) walk(x, at)
    }
  }
  walk(body, "")
  return found
}

const alternate = (roles: readonly string[], allowed: readonly string[], at: string): string[] =>
  roles.flatMap((role, i) => [
    ...(allowed.includes(role) ? [] : [`${at}[${i}] has role ${role}`]),
    ...(i > 0 && roles[i - 1] === role ? [`${at}[${i - 1}] and [${i}] are both ${role}`] : []),
  ])

/** Every call answered by what follows it at once, once each, and nothing answered that was not asked. */
const paired = (calls: readonly string[], results: readonly string[], at: string): string[] =>
  JSON.stringify([...calls].sort()) === JSON.stringify([...results].sort())
    ? []
    : [`${at}: calls [${calls.join(" ")}] are answered by [${results.join(" ")}]`]

const ids = (all: readonly string[], shape: RegExp): string[] => [
  ...all.filter((id) => !shape.test(id)).map((id) => `tool call id ${JSON.stringify(id)} does not match ${shape}`),
  ...all.filter((id, i) => all.indexOf(id) !== i).map((id) => `tool call id ${id} is used twice`),
]

const names = (all: readonly unknown[], shape: RegExp): string[] =>
  all.map(text).flatMap((name) => (shape.test(name) ? [] : [`function name ${JSON.stringify(name)} is refused`]))
const NAME = /^[a-zA-Z0-9_-]{1,64}$/
/** The Claudes that answer 400 to a forced tool, whatever their thinking. */
const UNFORCED = /claude-(?:(?:opus|sonnet)-5-[56]|(?:fable|mythos)-5-[12])/

const countKey = (v: unknown, key: string): number => {
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + countKey(x, key), 0)
  if (!isObj(v)) return 0
  return Object.entries(v).reduce((n, [k, x]) => n + (k === key ? 1 : OWN.has(k) ? 0 : countKey(x, key)), 0)
}
export const breakpoints = (body: unknown): number => countKey(body, "cache_control")

const anthropic = (body: Obj): string[] => {
  const messages = objs(body["messages"])
  const blocks = messages.map((m) =>
    typeof m["content"] === "string" ? [{ type: "text", text: m["content"] }] : objs(m["content"]),
  )
  const of = (i: number, type: string, key: string) =>
    (blocks[i] ?? []).filter((b) => b["type"] === type).map((b) => text(b[key]))
  const marks = breakpoints(body)
  const choice = isObj(body["tool_choice"]) ? text(body["tool_choice"]["type"]) : ""
  return [
    ...names(
      [...objs(body["tools"]).map((t) => t["name"]), ...messages.flatMap((_, i) => of(i, "tool_use", "name"))],
      NAME,
    ),
    ...(["any", "tool"].includes(choice) && UNFORCED.test(text(body["model"]))
      ? [`this Claude takes no forced tool`]
      : []),
    ...(messages[0]?.["role"] === "user" ? [] : ["messages[0] is not the user's"]),
    ...(messages.some((_, i) => of(i, "tool_use", "id").length) && !objs(body["tools"]).length
      ? ["tools were called and none is declared"]
      : []),
    ...(marks > 4 ? [`${marks} cache_control breakpoints: Anthropic takes 4`] : []),
    ...alternate(
      messages.map((m) => text(m["role"])),
      ["user", "assistant"],
      "messages",
    ),
    ...ids(
      messages.flatMap((_, i) => of(i, "tool_use", "id")),
      /^[a-zA-Z0-9_-]{1,64}$/,
    ),
    ...messages.flatMap((m, i) => [
      ...(blocks[i].length ? [] : [`messages[${i}] is empty`]),
      ...(m["role"] === "assistant"
        ? paired(of(i, "tool_use", "id"), of(i + 1, "tool_result", "tool_use_id"), `messages[${i}]`)
        : []),
      ...(i === 0 && of(0, "tool_result", "tool_use_id").length ? ["messages[0] answers a call nobody made"] : []),
      ...blocks[i].flatMap((b, j) => {
        const at = `messages[${i}].content[${j}]`
        if (b["type"] === "text" && !text(b["text"])) return [`${at} is an empty text block`]
        if (b["type"] === "tool_result" && blocks[i].slice(0, j).some((x) => x["type"] !== "tool_result"))
          return [`${at}: a tool_result stands after other content`]
        if (b["type"] !== "thinking") return []
        const extra = Object.keys(b).filter((k) => !["type", "thinking", "signature"].includes(k))
        return [
          ...(text(b["signature"]) ? [] : [`${at} is a thinking block with no signature`]),
          ...(extra.length ? [`${at} is a thinking block with ${extra.join(", ")}`] : []),
        ]
      }),
    ]),
  ]
}

const openai = (body: Obj, session: boolean): string[] => {
  const messages = objs(body["messages"])
  const calls = (m: Obj | undefined) => objs(m?.["tool_calls"]).map((c) => text(c["id"]))
  const answers = (from: number): string[] => {
    const out: string[] = []
    for (let i = from; messages[i]?.["role"] === "tool"; i++) out.push(text(messages[i]["tool_call_id"]))
    return out
  }
  const named = (all: unknown) => objs(all).map((x) => (isObj(x["function"]) ? x["function"]["name"] : undefined))
  return [
    ...names([...named(body["tools"]), ...messages.flatMap((m) => named(m["tool_calls"]))], NAME),
    ...(session && !text(body["prompt_cache_key"]) ? ["a conversation's request carries no prompt_cache_key"] : []),
    ...ids(messages.flatMap(calls), /^[a-zA-Z0-9_-]{1,40}$/),
    ...messages.flatMap((m, i) => [
      ...(m["role"] === "assistant" ? paired(calls(m), answers(i + 1), `messages[${i}]`) : []),
      ...(m["role"] === "tool" && !["assistant", "tool"].includes(text(messages[i - 1]?.["role"]))
        ? [`messages[${i}] answers a call nobody made`]
        : []),
      ...(m["role"] === "assistant" && messages[i + 1]?.["role"] === "assistant"
        ? [`messages[${i}] and [${i + 1}] are both the assistant's`]
        : []),
    ]),
  ]
}

const nullable = (v: unknown): boolean =>
  isObj(v) &&
  (v["nullable"] === true ||
    v["type"] === "null" ||
    (Array.isArray(v["type"]) && v["type"].includes("null")) ||
    [v["anyOf"], v["oneOf"]].some((branches) => objs(branches).some(nullable)))

interface Below {
  readonly child: unknown
  readonly at: string
  readonly must: boolean
}
/** What a schema leads to one step down: each child, where it stands, and whether a value has to have it. Google counts
 *  a required property, a branch of a union and an array that may not be empty; what may be left out, null or empty
 *  ends a loop. */
const below = (node: Obj): Below[] => {
  const required = Array.isArray(node["required"]) ? node["required"] : []
  const filled = typeof node["minItems"] === "number" && node["minItems"] > 0
  return Object.entries(node).flatMap(([key, value]): Below[] => {
    const each = (must: (name: string, child: unknown) => boolean): Below[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).map(([name, child]) => ({ child, at: `${key}.${name}`, must: must(name, child) }))
        : []
    switch (key) {
      case "properties":
        return each((name, child) => required.includes(name) && !nullable(child))
      case "anyOf":
      case "oneOf":
      case "allOf":
        return each(() => true)
      case "patternProperties":
      case "dependentSchemas":
        return each(() => false)
      case "prefixItems":
        return each(() => filled)
      case "items":
        return Array.isArray(value) ? each(() => filled) : [{ child: value, at: key, must: filled }]
      case "additionalProperties":
      case "additionalItems":
      case "propertyNames":
      case "contains":
      case "not":
      case "if":
      case "then":
      case "else":
        return [{ child: value, at: key, must: false }]
      default:
        return []
    }
  })
}

/** Gemini's rule on `$ref` in a schema, a tool's or an answer's: "ref loops are only supported if they include optional
 *  or nullable property values, or a potentially-zero-length array items". A reference to nowhere is refused too. */
export const refLoops = (schema: unknown): string[] => {
  if (!isObj(schema)) return []
  const target = (ref: string): unknown => {
    if (!ref.startsWith("#")) return undefined
    let at: unknown = schema
    for (const raw of ref.split("/").slice(1)) {
      const token = raw.replace(/~1/g, "/").replace(/~0/g, "~")
      at = typeof at === "object" && at !== null && Object.hasOwn(at, token) ? (at as Obj)[token] : undefined
    }
    return at
  }
  const found = new Set<string>()
  /** Each reference met, with the references a value of it has to have in turn, by where they stand. */
  const leads = new Map<string, Map<string, string>>()
  const walk = (node: unknown, at: string, from: Map<string, string> | undefined): void => {
    if (!isObj(node)) return
    const ref = node["$ref"]
    if (typeof ref === "string") {
      from?.set(ref, at)
      if (!leads.has(ref)) {
        const to = target(ref)
        const own = new Map<string, string>()
        leads.set(ref, own)
        if (to === undefined) found.add(`${at}: $ref ${ref} leads nowhere`)
        else walk(to, ref, own)
      }
    }
    for (const next of below(node)) walk(next.child, `${at}.${next.at}`, next.must ? from : undefined)
  }
  walk(schema, "#", undefined)
  for (const start of leads.keys()) {
    const seen = new Set<string>()
    const open = [start]
    while (open.length)
      for (const [ref, at] of leads.get(open.pop()!) ?? []) {
        if (ref === start) found.add(`a ref loop of required fields at ${at}`)
        if (!seen.has(ref)) open.push(ref)
        seen.add(ref)
      }
  }
  return [...found]
}

/** Every schema a Gemini request carries, by where it stands. */
const geminiSchemas = (body: Obj): [string, unknown][] => {
  const config = isObj(body["generationConfig"]) ? body["generationConfig"] : {}
  const declared = objs(body["tools"]).flatMap((t) => objs(t["functionDeclarations"]))
  return [
    ...declared.flatMap((d): [string, unknown][] =>
      ["parametersJsonSchema", "parameters"].map((key) => [`tool ${text(d["name"])} ${key}`, d[key]]),
    ),
    ...["responseJsonSchema", "responseSchema"].map((key): [string, unknown] => [key, config[key]]),
  ]
}

const gemini = (body: Obj, session: boolean): string[] => {
  const contents = objs(body["contents"])
  // A Gemini 2.x call has no id on the wire: its name says which it is.
  const of = (i: number, key: string) =>
    objs(contents[i]?.["parts"]).flatMap((p) => {
      const call = p[key]
      return isObj(call) ? [`${text(call["name"])}#${text(call["id"])}`] : []
    })
  const known = contents
    .flatMap((_, i) => of(i, "functionCall").map((c) => c.slice(c.indexOf("#") + 1)))
    .filter(Boolean)
  const declared = objs(body["tools"]).flatMap((t) => objs(t["functionDeclarations"]).map((d) => d["name"]))
  const called = contents.flatMap((_, i) => of(i, "functionCall").map((c) => c.slice(0, c.indexOf("#"))))
  return [
    ...names([...declared, ...called], /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/),
    ...(contents[0]?.["role"] === "model" && of(0, "functionCall").length
      ? ["contents[0] calls a function before the user has said anything"]
      : []),
    ...geminiSchemas(body).flatMap(([at, schema]) => refLoops(schema).map((said) => `${at}: ${said}`)),
    ...(session && isObj(body["cache_control"]) ? ["a conversation's request turns Gemini's own cache off"] : []),
    ...alternate(
      contents.map((c) => text(c["role"])),
      ["user", "model"],
      "contents",
    ),
    ...ids(known, /^[a-zA-Z0-9_-]{1,64}$/),
    ...contents.flatMap((c, i) => [
      ...(objs(c["parts"]).length ? [] : [`contents[${i}] is empty`]),
      ...(c["role"] === "model" ? paired(of(i, "functionCall"), of(i + 1, "functionResponse"), `contents[${i}]`) : []),
      ...(i === 0 && of(0, "functionResponse").length ? ["contents[0] answers a call nobody made"] : []),
    ]),
  ]
}

/** Every way `sent` breaks its wire's rules; none: the upstream would take it. */
export const violations = ({ format, body, session }: Sent): string[] => {
  if (!isObj(body)) return ["the body is not a JSON object"]
  const foreign = foreignKeys(format, body)
  if (format === "anthropic") return [...foreign, ...anthropic(body)]
  return [...foreign, ...(format === "gemini" ? gemini(body, session) : openai(body, session))]
}

/** The signatures a body carries, thinking's and a Gemini part's: none may show up on another vendor's wire. */
export const signatures = (body: unknown): string[] => {
  const out: string[] = []
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk)
    if (!isObj(v)) return
    for (const [key, x] of Object.entries(v))
      if ((key === "signature" || key === "thoughtSignature") && typeof x === "string") out.push(x)
      else if (!OWN.has(key)) walk(x)
  }
  walk(body)
  return out
}

/** A request's shape, one line a message: its role and its parts, a run of one kind counted. For a test to compare. */
export const outline = (format: Format, body: unknown): string[] => {
  const b = isObj(body) ? body : {}
  const kinds = (m: Obj): string[] => {
    if (format === "gemini")
      return objs(m["parts"]).map((p) => (p["functionCall"] ? "call" : p["functionResponse"] ? "result" : "text"))
    if (format === "openai-compatible")
      return m["role"] === "tool"
        ? ["result"]
        : [...(m["content"] ? ["text"] : []), ...objs(m["tool_calls"]).map(() => "call")]
    const names: Record<string, string> = { tool_use: "call", tool_result: "result" }
    return typeof m["content"] === "string"
      ? ["text"]
      : objs(m["content"]).map((p) => names[text(p["type"])] ?? text(p["type"]))
  }
  return objs(b[format === "gemini" ? "contents" : "messages"]).map((m) => {
    const runs: [string, number][] = []
    for (const k of kinds(m)) {
      const last = runs.at(-1)
      if (last?.[0] === k) last[1]++
      else runs.push([k, 1])
    }
    return `${text(m["role"])}: ${runs.map(([k, n]) => (n > 1 ? `${k}×${n}` : k)).join(" ")}`
  })
}
