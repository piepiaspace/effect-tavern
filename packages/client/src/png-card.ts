// The character card a picture carries, as SillyTavern saves one: a PNG text chunk named `ccv3` (or `chara`, the older
// spec) whose text is the card's JSON in base64. Only the chunks are walked; the picture itself is never decoded.
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
const ascii = (bytes: Uint8Array): string => new TextDecoder("latin1").decode(bytes)

/** A text chunk's keyword and its text, still bytes; none for a chunk that is compressed or cut short. */
const textOf = (type: string, data: Uint8Array): { keyword: string; text: Uint8Array } | undefined => {
  const end = data.indexOf(0)
  if (end < 0) return undefined
  const keyword = ascii(data.subarray(0, end)).toLowerCase()
  if (type === "tEXt") return { keyword, text: data.subarray(end + 1) }
  // iTXt: a compression flag and method, then a language tag and a translated keyword, each closed by a NUL
  const language = data.indexOf(0, end + 3)
  const translated = language < 0 ? -1 : data.indexOf(0, language + 1)
  return data[end + 1] !== 0 || translated < 0 ? undefined : { keyword, text: data.subarray(translated + 1) }
}

const jsonOf = (base64: Uint8Array): string | undefined => {
  try {
    const bytes = Uint8Array.from(atob(ascii(base64)), (c) => c.charCodeAt(0))
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    const card: unknown = JSON.parse(json)
    return typeof card === "object" && card !== null && !Array.isArray(card) ? json : undefined
  } catch {
    return undefined
  }
}

/** The card's JSON as the picture holds it, `ccv3` before `chara`; none in a plain picture, or in bytes that are no PNG. */
export const pngCard = (bytes: Uint8Array): string | undefined => {
  if (!SIGNATURE.every((b, i) => bytes[i] === b)) return undefined
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const found = new Map<string, string>()
  // a chunk: its length, its type, its data, its checksum
  let at = SIGNATURE.length
  while (at + 12 <= bytes.length) {
    const start = at + 8
    const end = start + view.getUint32(at)
    if (end + 4 > bytes.length) break
    const type = ascii(bytes.subarray(at + 4, start))
    const chunk = type === "tEXt" || type === "iTXt" ? textOf(type, bytes.subarray(start, end)) : undefined
    if (chunk && (chunk.keyword === "ccv3" || chunk.keyword === "chara") && !found.has(chunk.keyword)) {
      const json = jsonOf(chunk.text)
      if (json !== undefined) found.set(chunk.keyword, json)
    }
    at = end + 4
  }
  return found.get("ccv3") ?? found.get("chara")
}
