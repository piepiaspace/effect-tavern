import type { NoteMeta } from "@effect-tavern/runtime/src/context-engine/notes.ts"

export interface NoteGroup {
  /** The first name its keys share; none for notes that share theirs with no other. */
  readonly name?: string
  readonly notes: readonly { readonly note: NoteMeta; readonly label: string }[]
}
/** Notes by the first name of their keys, each group where its newest note stands; the lone ones last, together. */
export const noteGroups = (notes: readonly NoteMeta[]): NoteGroup[] => {
  const by = new Map<string, NoteMeta[]>()
  for (const n of notes) {
    const first = n.key.split("/", 1)[0]
    by.set(first, [...(by.get(first) ?? []), n])
  }
  const lone = [...by.values()].filter((g) => g.length === 1).flat()
  return [
    ...[...by]
      .filter(([, g]) => g.length > 1)
      .map(([name, g]) => ({
        name,
        notes: g.map((note) => ({ note, label: note.key.slice(name.length + 1) || name })),
      })),
    ...(lone.length ? [{ notes: lone.map((note) => ({ note, label: note.key })) }] : []),
  ]
}

/** One to four names joined by "/", as the harness keeps a key. */
export const isNoteKey = (raw: string): boolean => {
  const names = raw.split("/").filter((s) => s.trim())
  return names.length >= 1 && names.length <= 4
}
