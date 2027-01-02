import { isNoteKey, type NoteMeta } from "@effect-tavern/runtime/src/context-engine/notes.ts"
export { isNoteKey }

export interface NoteGroup<T extends Pick<NoteMeta, "key"> = NoteMeta> {
  /** The first name its keys share; none for notes that share theirs with no other. */
  readonly name?: string
  readonly notes: readonly { readonly note: T; readonly label: string }[]
}
/** Notes by the first name of their keys, each group where its newest note stands; the lone ones last, together. */
export const noteGroups = <T extends Pick<NoteMeta, "key">>(notes: readonly T[]): NoteGroup<T>[] => {
  const by = new Map<string, T[]>()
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

/** Compresses sorted turn numbers into compact ranges (`1–3, 5, 8–9`, or `1–32 · 16` when > 3 disjoint runs). */
export const formatTurnRanges = (turns: readonly number[]): string => {
  const uniq = [...new Set(turns)].sort((a, b) => a - b)
  if (!uniq.length) return ""
  const runs: [number, number][] = []
  for (const n of uniq) {
    const last = runs.at(-1)
    if (last && n === last[1] + 1) last[1] = n
    else runs.push([n, n])
  }
  if (runs.length > 3) return `${uniq[0]}–${uniq.at(-1)} · ${uniq.length}`
  return runs.map(([a, b]) => (a === b ? String(a) : `${a}–${b}`)).join(", ")
}
