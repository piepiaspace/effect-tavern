// The quick inputs as the Writing page edits them (the 快捷输入 tab), pure: a format key and a snippet are both an
// Insert (`text` before the caret, `after` behind it); the editor holds the two halves and whether the caret lands
// between them (`after` present, a pair) or at the end (no `after`). A snippet adds its name and its
// channel (note: a word to the narrator).
import type { Format, Snippet } from "@effect-tavern/runtime/src/fragment.ts"

import { newId } from "./id.ts"

export interface InsertDraft {
  id: string
  label: string // a key's glyph, or a snippet's name
  between: boolean // the caret lands between the halves (a pair); off, `after` is dropped
  text: string
  after: string
  note: boolean // snippets only
}
export const emptyDraft = (snippet: boolean): InsertDraft => ({
  id: newId(snippet ? "snippet" : "format"),
  label: "",
  between: !snippet,
  text: "",
  after: "",
  note: snippet,
})
export const draftOfFormat = (f: Format): InsertDraft => ({
  id: f.id,
  label: f.label,
  between: f.after !== undefined,
  text: f.text,
  after: f.after ?? "",
  note: false,
})
export const draftOfSnippet = (s: Snippet): InsertDraft => ({
  id: s.id,
  label: s.name,
  between: s.after !== undefined,
  text: s.text,
  after: s.after ?? "",
  note: !!s.note,
})
/** A key from the editor: the glyph is what is typed when the label is blank; nothing to insert is no key. */
export const formatOf = (d: InsertDraft): Format | undefined => {
  const text = d.text
  const after = d.between ? d.after : ""
  if (!text && !after) return undefined
  const label = d.label.trim() || text + after
  return d.between && after ? { id: d.id, label, text, after } : { id: d.id, label, text }
}
/** A snippet from the editor: it needs a name and something to insert (the note channel itself is built into the composer). */
export const snippetOf = (d: InsertDraft): Snippet | undefined => {
  const name = d.label.trim()
  const text = d.text
  const after = d.between ? d.after : ""
  if (!name || (!text && !after)) return undefined
  return {
    id: d.id,
    name,
    text,
    ...(d.between && after && { after }),
    ...(d.note && { note: true }),
  }
}
/** What an insert puts into the box (`text` + `after`), without a synthetic caret mark. */
export const caretOf = (i: { text: string; after?: string }): string => `${i.text}${i.after ?? ""}`
