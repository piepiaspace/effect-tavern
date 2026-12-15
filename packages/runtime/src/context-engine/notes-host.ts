// What an off-stage pass sees of a branch's notes: the directory in its request, and `host.notes` in the sandbox.
import type { ObjectId } from "../storage.ts"
import type { HostTools } from "../sandbox/index.ts"
import type { Json } from "../sandbox/policy.ts"
import { MAX_EVIDENCE_BYTES, truncateUtf8, utf8Bytes, type StoryContextPort } from "./evidence.ts"
import { cleanKey, notesUnder, searchNotes, type NoteMeta, type Notes } from "./notes.ts"

/** Past this many notes the directory names groups, not notes. */
export const MAX_LISTED_NOTES = 64
const MAX_SHOWN_REFS = 8
const MAX_GROUP_NAMES = 12

const byKey = (a: NoteMeta, b: NoteMeta) => (a.key < b.key ? -1 : 1)
const lineOf = (n: NoteMeta) =>
  `${n.key} — ${n.summary} [turns: ${n.turnRefs
    .slice(-MAX_SHOWN_REFS)
    .map((id) => `#${id}`)
    .join(", ")}]`

/** The notes in force as a directory, by key: a line each, or a line a first name when there are many and `grouped` is true. */
export const noteDirectory = (notes: Notes, { grouped = true }: { readonly grouped?: boolean } = {}): string[] => {
  const all = [...notes.values()].sort(byKey)
  if (!grouped || all.length <= MAX_LISTED_NOTES) return all.map(lineOf)
  const groups = new Map<string, NoteMeta[]>()
  for (const n of all) {
    const first = n.key.split("/", 1)[0]
    const group = groups.get(first)
    if (group) group.push(n)
    else groups.set(first, [n])
  }
  const lines = [...groups].map(([first, group]) => {
    if (group.length === 1) return lineOf(group[0])
    const names = group.slice(0, MAX_GROUP_NAMES).map((n) => n.key.slice(first.length + 1) || first)
    const more = group.length - names.length
    return `${first}/ — ${group.length} notes: ${names.join(", ")}${more ? `, +${more}` : ""}`
  })
  const more = lines.length - MAX_LISTED_NOTES
  return more > 0 ? [...lines.slice(0, MAX_LISTED_NOTES), `+${more}`] : lines
}

const entry = (n: NoteMeta) => ({
  key: n.key,
  summary: n.summary,
  turnRefs: n.turnRefs,
  updatedAtTurn: n.updatedAtTurn,
})

/** `host.notes`: read-only, each answer within the evidence budget. `read`: where the keys whose body came back whole
 *  are kept, for a stage that may rewrite only what it read (a dream). */
export const notesHost = (
  notes: Notes,
  port: Pick<StoryContextPort, "readNoteBodies">,
  read?: Set<string>,
): HostTools => {
  const cache = new Map<ObjectId, string>()
  const bodies = (hashes: readonly ObjectId[]): ReadonlyMap<ObjectId, string> => {
    const missing = [...new Set(hashes)].filter((h) => !cache.has(h))
    if (missing.length) {
      for (const [h, body] of port.readNoteBodies(missing)) cache.set(h, body)
    }
    return cache
  }
  const listed = (found: readonly NoteMeta[]): Json => {
    const fit: ReturnType<typeof entry>[] = []
    let used = 64 // the envelope
    for (const n of found) {
      used += utf8Bytes(JSON.stringify(entry(n))) + 1
      if (used > MAX_EVIDENCE_BYTES) break
      fit.push(entry(n))
    }
    return { notes: fit, truncated: fit.length < found.length }
  }
  return {
    "notes.list": ([prefix]) => {
      if (prefix !== undefined && prefix !== null && typeof prefix !== "string")
        throw new TypeError("host.notes.list(prefix?): prefix must be a string")
      return listed(notesUnder(notes, prefix ?? ""))
    },
    "notes.search": ([query]) => {
      if (typeof query !== "string") throw new TypeError("host.notes.search(query): query must be a string")
      return listed(searchNotes(notes, query, bodies))
    },
    "notes.read": ([keys]) => {
      if (!Array.isArray(keys) || !keys.every((k) => typeof k === "string"))
        throw new TypeError("host.notes.read(keys): keys must be an array of note keys")
      const found = [...new Set(keys.map(cleanKey))].map((key) => {
        const n = notes.get(key)
        if (!n) throw new Error(`no note "${key}"`)
        return n
      })
      const texts = port.readNoteBodies(found.map((n) => n.bodyHash))
      // each note may take an even share of what the ones before it left
      let room = MAX_EVIDENCE_BYTES - 64
      return found.map((n, i) => {
        const shell = { key: n.key, turnRefs: n.turnRefs, truncated: true }
        const share = Math.floor(room / (found.length - i)) - utf8Bytes(JSON.stringify(shell)) - 16
        const { text: body, truncated } = truncateUtf8(texts.get(n.bodyHash) ?? "", share, "json")
        const out = { key: n.key, body, turnRefs: n.turnRefs, ...(truncated && { truncated }) }
        if (!truncated) read?.add(n.key)
        room -= utf8Bytes(JSON.stringify(out)) + 1
        return out
      })
    },
  }
}
