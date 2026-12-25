// Reading a SillyTavern card (#31, #375): the card a file holds, and a V2/V3 card unrolled into the document ST's own
// assembly would produce, each block with the place in the card it was read from. `tavern card unroll`, the catalog's
// `cards.unroll` and the composer's dropped pictures all read cards here. It writes none, and it runs in a browser.
type Raw = Record<string, unknown>
type Entry = Raw & {
  name?: string
  comment?: string
  id?: string | number
  position?: string
  extensions?: { position?: number; depth?: number; role?: number; selectiveLogic?: number }
}
type CardData = Raw & { name?: string; character_book?: { entries?: Entry[] } }
type CardFile = Raw & { spec?: string; data?: CardData }
export type Block = {
  kind: string
  heading: string
  text: string
  sourcePath: string
  chars: number
  bytes: number
  entry?: { name: string; constant: boolean; position: string; order: number; depth?: number; role?: string }
}
export type Trigger = { name: string; order: number; keys: string[]; secondary: string[]; logic?: string }
export type Unrolled = {
  name: string
  spec: string
  blocks: Block[]
  triggers: Trigger[]
  disabled: Block[]
  macros: string[]
  extensions: string[]
  creator?: string
  characterVersion?: string
  tags: string[]
}

const PNG = [137, 80, 78, 71, 13, 10, 26, 10]
const isPng = (bytes: Uint8Array) => PNG.every((b, i) => bytes[i] === b)
const latin1 = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes)

/** A text chunk's keyword and its text, still bytes; none for a chunk that is compressed or cut short. */
const textOf = (type: string, data: Uint8Array): { keyword: string; text: Uint8Array } | undefined => {
  const end = data.indexOf(0)
  if (end < 0) return undefined
  const keyword = latin1(data.subarray(0, end)).toLowerCase()
  if (type === "tEXt") return { keyword, text: data.subarray(end + 1) }
  // iTXt: a compression flag and method, then a language tag and a translated keyword, each closed by a NUL
  const language = data.indexOf(0, end + 3)
  const translated = language < 0 ? -1 : data.indexOf(0, language + 1)
  return data[end + 1] !== 0 || translated < 0 ? undefined : { keyword, text: data.subarray(translated + 1) }
}

const jsonOf = (base64: Uint8Array): string | undefined => {
  try {
    const bytes = Uint8Array.from(atob(latin1(base64)), (c) => c.charCodeAt(0))
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    const card: unknown = JSON.parse(json)
    return typeof card === "object" && card !== null && !Array.isArray(card) ? json : undefined
  } catch {
    return undefined
  }
}

/** The JSON of the card a picture carries, exactly as the picture holds it: a PNG text chunk named `ccv3` (or `chara`,
 *  the older spec) in base64. None in a plain picture, or in bytes that are no PNG. Only the chunks are walked, as far
 *  as they go; the picture is never decoded and no checksum is read. */
export const pngCard = (bytes: Uint8Array): string | undefined => {
  if (!isPng(bytes)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const found = new Map<string, string>()
  // a chunk: its length, its type, its data, its checksum
  let at = PNG.length
  while (at + 12 <= bytes.length) {
    const start = at + 8
    const end = start + view.getUint32(at)
    if (end + 4 > bytes.length) break
    const type = latin1(bytes.subarray(at + 4, start))
    const chunk = type === "tEXt" || type === "iTXt" ? textOf(type, bytes.subarray(start, end)) : undefined
    if (chunk && (chunk.keyword === "ccv3" || chunk.keyword === "chara") && !found.has(chunk.keyword)) {
      const json = jsonOf(chunk.text)
      if (json !== undefined) found.set(chunk.keyword, json)
    }
    at = end + 4
  }
  return found.get("ccv3") ?? found.get("chara")
}

/** A card file's bytes, a picture or JSON, as the card. */
export const parseCard = (bytes: Uint8Array): CardFile => {
  const json = isPng(bytes) ? pngCard(bytes) : new TextDecoder().decode(bytes)
  if (json === undefined) throw new Error("no readable ccv3 or chara card in the PNG")
  return JSON.parse(json)
}

// ST's extension numbers (world-info.js): position, role, selectiveLogic.
const positions = ["before_char", "after_char", "an_top", "an_bottom", "at_depth", "em_top", "em_bottom", "outlet"]
const roles = ["system", "user", "assistant"]
const logics = ["AND_ANY", "NOT_ALL", "NOT_ANY", "AND_ALL"]

// `card sort` places whole source paragraphs (split on blank lines), so a field keeps its own paragraphs; the heading
// is a paragraph of its own that sort never places.
const paragraph = (s: string) =>
  s
    .replace(/\r\n?/g, "\n")
    .replace(/\n[\t ]*\n(?:[\t ]*\n)+/g, "\n\n")
    .trim()
const section = (heading: string, text: string) => [heading, paragraph(text)].filter(Boolean).join("\n\n")

/** ST's example parsing: force a leading <START>, split on it, prefix each block with the marker, drop line 0,
 *  open a message on a line starting `name:`; lines before the first speaker ride into the first message. */
export const examples = (raw: string, user: string, char: string) => {
  let s = raw.replace(/\r\n?/g, "\n").trim()
  if (!s) return []
  if (!s.startsWith("<START>")) s = `<START>\n${s}`
  return s
    .split(/<START>/i)
    .slice(1)
    .map((block) => {
      const out: { role: "example_user" | "example_assistant"; text: string }[] = []
      let lines: string[] = []
      let speaker: "example_user" | "example_assistant" | undefined
      let speakerPrefix = ""
      const flush = () => {
        if (!speaker) return
        out.push({
          role: speaker,
          text: lines.join("\n").replace(speakerPrefix, "").trim(),
        })
        lines = []
      }
      for (const line of `<START>\n${block.trim()}\n`.split("\n").slice(1)) {
        const prefix = [`${user}:`, "{{user}}:"].find((value) => line.startsWith(value))
        const assistantPrefix = [`${char}:`, "{{char}}:"].find((value) => line.startsWith(value))
        const next = prefix ? "example_user" : assistantPrefix ? "example_assistant" : undefined
        const nextPrefix = prefix ?? assistantPrefix
        if (next && (next !== speaker || nextPrefix !== speakerPrefix)) {
          flush()
          speaker = next
          speakerPrefix = nextPrefix!
        }
        lines.push(line)
      }
      flush()
      return out
    })
}

const block = (kind: string, heading: string, text: string, sourcePath: string): Block => ({
  kind,
  heading,
  text,
  sourcePath,
  chars: text.length,
  bytes: new TextEncoder().encode(text).length,
})

export const unroll = (card: CardFile, options: { expandMacros?: boolean; user?: string } = {}): Unrolled => {
  if (card.spec !== "chara_card_v2" && card.spec !== "chara_card_v3")
    throw new Error(`not a V2/V3 card (spec: ${card.spec ?? "none"}); V1 cards are not handled`)
  const data = card.data ?? {}
  const char = String(data.name ?? "")
  const creatorNotes = [
    { path: "/data/creator_notes", value: data.creator_notes },
    { path: "/data/creatorcomment", value: data.creatorcomment },
    { path: "/creatorcomment", value: card.creatorcomment },
  ].find((candidate) => typeof candidate.value === "string" && candidate.value.trim())
  const macros = new Set<string>()
  const expand = (s: unknown) => {
    const raw = typeof s === "string" ? s : ""
    const out = options.expandMacros
      ? raw.replace(/\{\{char\}\}/gi, char).replace(/\{\{user\}\}/gi, options.user ?? "User")
      : raw
    for (const m of out.matchAll(/\{\{[^{}]*\}\}/g)) macros.add(m[0])
    return out
  }
  const entries = (data.character_book?.entries ?? [])
    .map((e, i) => {
      const ext = e.extensions ?? {}
      const position =
        typeof ext.position === "number"
          ? (positions[ext.position] ?? `position ${ext.position}`)
          : (e.position ?? "before_char")
      return {
        sourceIndex: i,
        enabled: e.enabled !== false,
        meta: {
          name: String(e.comment || e.name || `#${e.id ?? i}`),
          constant: e.constant === true,
          position,
          order: Number(e.insertion_order ?? 100),
          ...(position === "at_depth" && {
            depth: Number(ext.depth ?? 4),
            role: roles[ext.role ?? 0] ?? String(ext.role),
          }),
        },
        selective: e.selective !== false,
        logic: logics[ext.selectiveLogic ?? 0] ?? String(ext.selectiveLogic),
        keys: ((e.keys ?? []) as unknown[]).map(String),
        secondary: ((e.secondary_keys ?? []) as unknown[]).map(String),
        content: e.content,
      }
    })
    // ST sorts activated entries by order and inserts so the highest order sits last, nearest the card text.
    .sort((a, b) => a.meta.order - b.meta.order)
  const entryBlock = (e: (typeof entries)[number]): Block => {
    const m = e.meta
    const where = m.position === "at_depth" ? `at_depth ${m.depth} ${m.role}` : m.position
    const heading = `${where} · ${m.name} (${m.constant ? "constant" : "selective"}, order ${m.order})`
    return { ...block("entry", heading, expand(e.content), `/data/character_book/entries/${e.sourceIndex}`), entry: m }
  }
  const live = entries.filter((e) => e.enabled)
  const at = (...ps: string[]) => live.filter((e) => ps.includes(e.meta.position)).map(entryBlock)
  const field = (kind: string, value: unknown, sourcePath = `/data/${kind}`): Block[] =>
    typeof value === "string" && value.trim() ? [block(kind, kind, expand(value), sourcePath)] : []
  // The Author's Note sits at ST's default depth 4, its top before its bottom; other positions without a depth sort last.
  const an = ["an_top", "an_bottom"]
  const deep = (m: (typeof entries)[number]["meta"]) => m.depth ?? (an.includes(m.position) ? 4 : -1)
  const rank = (m: (typeof entries)[number]["meta"]) => (an.includes(m.position) ? an.indexOf(m.position) : an.length)
  const depth = live
    .filter((e) => !["before_char", "after_char", "em_top", "em_bottom"].includes(e.meta.position))
    .sort((a, b) => deep(b.meta) - deep(a.meta) || rank(a.meta) - rank(b.meta) || a.meta.order - b.meta.order)
    .map(entryBlock)
  const blocks: Block[] = [
    ...field("system_prompt", data.system_prompt),
    ...at("before_char"),
    ...field("description", data.description),
    ...field("personality", data.personality),
    ...field("scenario", data.scenario),
    ...at("after_char"),
    ...at("em_top"),
    ...examples(expand(data.mes_example), options.user ?? "User", char)
      .filter((ms) => ms.length)
      .map((ms, i) => {
        const text = ms.map((m) => `${m.role}: ${m.text}`).join("\n")
        return block("mes_example", `mes_example ${i + 1}`, text, "/data/mes_example")
      }),
    ...at("em_bottom"),
    ...field("first_mes", data.first_mes),
    ...((data.alternate_greetings ?? []) as unknown[]).flatMap((g, i) =>
      field(`alternate_greetings[${i}]`, g, `/data/alternate_greetings/${i}`),
    ),
    ...((data.group_only_greetings ?? []) as unknown[]).flatMap((g, i) =>
      field(`group_only_greetings[${i}]`, g, `/data/group_only_greetings/${i}`),
    ),
    ...field("creator_notes", creatorNotes?.value, creatorNotes?.path),
    ...depth,
    ...field("post_history_instructions", data.post_history_instructions),
  ]
  return {
    name: char,
    spec: card.spec,
    blocks,
    triggers: live
      .filter((e) => !e.meta.constant)
      .map((e) => ({
        name: e.meta.name,
        order: e.meta.order,
        keys: e.keys.map(expand),
        secondary: e.secondary.map(expand),
        ...(e.selective && e.secondary.length && { logic: e.logic }),
      })),
    disabled: entries.filter((e) => !e.enabled).map(entryBlock),
    macros: [...macros],
    extensions: Object.keys(data.extensions ?? {}),
    ...(typeof (data.creator ?? card.creator) === "string" && { creator: String(data.creator ?? card.creator) }),
    ...(typeof data.character_version === "string" && { characterVersion: data.character_version }),
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
  }
}

export const markdown = (u: Unrolled) =>
  [
    `# ${u.name}\n${u.spec}; extensions: ${u.extensions.join(", ") || "none"}`,
    ...u.blocks.map((b) => section(`## ${b.heading}`, b.text)),
    ...(u.triggers.length
      ? [
          `## triggers\n\n${u.triggers
            .map(
              (t) =>
                `- ${t.name} (order ${t.order}): ${t.keys.join(", ")}${t.secondary.length ? `; secondary ${t.secondary.join(", ")}${t.logic ? ` (${t.logic})` : ""}` : ""}`,
            )
            .join("\n")}`,
        ]
      : []),
    ...(u.disabled.length ? ["## disabled", ...u.disabled.map((b) => section(`### ${b.heading}`, b.text))] : []),
    `not expanded: ${u.macros.join(" ") || "none"}`,
  ].join("\n\n")
