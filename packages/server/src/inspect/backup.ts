// A story's or a free chat's backup (export.ts, export-chat.ts): one conversation, its texts beside its tree. The fields
// are read as they are found, whatever the version says: a backup without a field is one with nothing in it, and a file
// that is no backup is told by its own keys.
import type { Snapshot } from "@effect-tavern/runtime/src/log.ts"
import type { ChatBackup } from "../export-chat.ts"
import type { StoryBackup } from "../export.ts"
import { namedBy } from "./facts.ts"
import { at, bytesOf, isObj, json, num, objs, str, type Obj } from "./raw.ts"
import type { Blob, BlobRef, Conversation, Opened, RawNode, TreeSource } from "./source.ts"

const keysOf = (o: Obj): Obj[] =>
  Object.keys(o).map((key) => {
    const v = o[key]
    const type = Array.isArray(v) ? `array of ${(v as unknown[]).length}` : v === null ? "null" : typeof v
    return { key, type, bytes: bytesOf(json(v)) }
  })

const kindOf = (format: string, raw: Obj): string => {
  if (format === "effect-tavern/story") return "story"
  if (format === "effect-tavern/chat") return "chat"
  if (isObj(at<ChatBackup>(raw, "chat"))) return "chat"
  return isObj(at<StoryBackup>(raw, "story")) ? "story" : "unknown"
}

/** Ids a node lacks or repeats leave it out of the tree: they are counted, not guessed. */
const nodesOf = (snapshot: Obj, notes: string[]): Map<number, RawNode> => {
  const nodes = new Map<number, RawNode>()
  let bad = 0
  const listed = at<Snapshot<unknown>>(snapshot, "nodes")
  for (const node of objs(listed)) {
    const id = num(node["id"])
    if (id === undefined || nodes.has(id)) {
      bad++
      continue
    }
    nodes.set(id, { id, parent: num(node["parent"]) ?? null, bytes: bytesOf(json(node)), json: node })
  }
  if (bad) notes.push(`${bad} nodes have no id of their own and are left out`)
  return nodes
}

/** The texts a backup carries, whatever map it keeps them in. */
const bodiesOf = (raw: Obj): Map<string, string> => {
  const bodies = new Map<string, string>()
  for (const map of [at<StoryBackup>(raw, "notes"), at<StoryBackup>(raw, "attachments"), at<ChatBackup>(raw, "blobs")])
    if (isObj(map))
      for (const hash of Object.keys(map)) {
        const text = str(map[hash])
        if (text !== undefined) bodies.set(hash, text)
      }
  return bodies
}

export const REFS = 20
const blobsOf = (id: number | null, nodes: Map<number, RawNode>, bodies: Map<string, string>): Blob[] => {
  const kinds = new Map<string, string[]>()
  const refs = new Map<string, BlobRef[]>()
  for (const node of nodes.values())
    for (const named of namedBy(node.json)) {
      const k = kinds.get(named.hash)
      if (!k) kinds.set(named.hash, [named.kind])
      else if (!k.includes(named.kind)) k.push(named.kind)
      const r = refs.get(named.hash)
      if (!r) refs.set(named.hash, [{ conversation: id, node: node.id }])
      else if (r[r.length - 1].node !== node.id) r.push({ conversation: id, node: node.id })
    }
  const out: Blob[] = []
  for (const [hash, text] of bodies) {
    const r = refs.get(hash) ?? []
    out.push({ hash, bytes: bytesOf(text), kinds: kinds.get(hash) ?? [], refs: r.slice(0, REFS), refCount: r.length })
  }
  return out.sort((a, b) => b.bytes - a.bytes)
}

const treeOf = (c: Conversation, nodes: Map<number, RawNode>, bodies: Map<string, string>): TreeSource => ({
  conversations: [c],
  each: (_, visit) => {
    for (const node of nodes.values()) visit(node)
    return 0
  },
  node: (_, id) => nodes.get(id),
  body: (hash) => bodies.get(hash),
  blobs: (_, most) => {
    const all = blobsOf(c.id, nodes, bodies)
    let bytes = 0
    for (const b of all) bytes += b.bytes
    return { total: all.length, bytes, top: most ? all.slice(0, most) : all }
  },
  hashes: (prefix) => [...bodies.keys()].filter((hash) => hash.startsWith(prefix)),
  calls: () => [],
  failedCalls: () => [],
  media: () => undefined,
  close: () => {},
})

/** None: the JSON holds no tree and does not call itself a backup. */
export const backupOf = (raw: unknown, bytes: number): Opened | undefined => {
  if (!isObj(raw)) return undefined
  const format = str(at<StoryBackup>(raw, "format")) ?? ""
  const inner = at<StoryBackup>(raw, "snapshot")
  const snapshot = isObj(inner) ? inner : raw
  const hasTree = Array.isArray(at<Snapshot<unknown>>(snapshot, "nodes"))
  if (!hasTree && !format.startsWith("effect-tavern/")) return undefined

  const kind = kindOf(format, raw)
  const notes: string[] = []
  const row = kind === "chat" ? at<ChatBackup>(raw, "chat") : at<StoryBackup>(raw, "story")
  const card = at<StoryBackup>(raw, "card")
  const about: Obj = isObj(row) ? row : {}
  const nodes = nodesOf(snapshot, notes)
  if (!hasTree) notes.push("no snapshot.nodes: there is no tree to read")
  if (kind === "unknown" || !hasTree) notes.push(`format ${format || "none"}: read by the keys it has`)
  const facts: Obj = {}
  const exported = at<StoryBackup>(raw, "exported")
  if (exported !== undefined) facts["exported"] = exported
  if (isObj(card)) facts["card"] = card
  if (kind === "chat") facts["settings"] = at<ChatBackup["chat"]>(about, "settings") ?? null
  if (kind === "story") {
    const choices = at<StoryBackup["story"]>(about, "choices")
    if (choices !== undefined) facts["choices"] = choices
    if ("policy" in about) facts["policy"] = about["policy"] ?? null
  }
  const grant = at<ChatBackup>(raw, "grant")
  if (grant !== undefined) facts["grant"] = grant
  if (kind === "unknown" || !hasTree) facts["keys"] = keysOf(raw)
  const conversation: Conversation = {
    kind,
    id: num(at<StoryBackup["story"]>(about, "id")) ?? null,
    title: str(at<StoryBackup["story"]>(about, "title")) ?? null,
    card: isObj(card) ? (str(card["title"]) ?? str(card["id"]) ?? null) : null,
    head: num(at<Snapshot<unknown>>(snapshot, "head")) ?? null,
  }
  return {
    about: {
      format: kind === "unknown" ? "json" : kind,
      version: num(at<StoryBackup>(raw, "version")) ?? null,
      bytes,
      facts,
      notes,
    },
    tree: treeOf(conversation, nodes, bodiesOf(raw)),
  }
}

/** JSON of no kind the tavern writes: its keys, and nothing to look into. */
export const unknownJson = (raw: unknown, bytes: number): Opened => ({
  about: {
    format: "json",
    version: isObj(raw) ? (num(raw["version"]) ?? null) : null,
    bytes,
    facts: isObj(raw) ? { keys: keysOf(raw) } : { type: Array.isArray(raw) ? "array" : typeof raw },
    notes: ["neither a story's nor a chat's backup: only its keys are shown"],
  },
})
