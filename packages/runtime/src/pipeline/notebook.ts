import type { StageNotebook, Turn } from "../journal.ts"
import { FLOOR } from "../polish.ts"

/** Resolve the effective branch notebook at the end of `path`: `nextDirection` belongs only to its own turn,
 *  while `beats` and `offscreen` carry forward across quiet turns and transcript cuts until replaced or cleared.
 *  A player's replacement (`notebookEdited`) is authoritative for every field, even when empty. */
export const resolveNotebook = (path: readonly Turn[], nextDirection?: string): StageNotebook | undefined => {
  let beats: StageNotebook["beats"]
  let offscreen: StageNotebook["offscreen"]
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i]
    if (beats === undefined && node.notebook?.beats !== undefined) beats = node.notebook.beats
    if (offscreen === undefined && node.notebook?.offscreen !== undefined) offscreen = node.notebook.offscreen
    if (node.notebookEdited || (beats !== undefined && offscreen !== undefined)) break
  }
  return nextDirection || beats?.length || offscreen?.length
    ? {
        ...(nextDirection && { nextDirection }),
        ...(beats?.length && { beats }),
        ...(offscreen?.length && { offscreen }),
      }
    : undefined
}

/** Normalize sleep-time director output into a node patch. Empty arrays are stored only as tombstones when clearing
 *  inherited ancestor items; otherwise quiet fields are omitted so the turn stays a no-op. */
export const buildSleepNotes = (
  notes: {
    readonly nextDirection?: string
    readonly beats?: readonly string[]
    readonly offscreen?: readonly string[]
    readonly motifs?: readonly string[]
  },
  inherited: StageNotebook | undefined,
  includeMotifs: boolean,
): { readonly notebook?: StageNotebook; readonly motifs?: readonly string[] } | undefined => {
  const nextDirection = notes.nextDirection?.trim()
  const beats = notes.beats?.map((s) => s.trim()).filter(Boolean)
  const offscreen = notes.offscreen?.map((s) => s.trim()).filter(Boolean)
  const motifs = includeMotifs ? [...new Set(notes.motifs?.map((s) => s.trim()).filter(Boolean))] : []
  const notebook: StageNotebook = {
    ...(nextDirection && { nextDirection }),
    ...(beats !== undefined && (beats.length > 0 || inherited?.beats?.length) && { beats }),
    ...(offscreen !== undefined && (offscreen.length > 0 || inherited?.offscreen?.length) && { offscreen }),
  }
  const hasNotebook = Object.keys(notebook).length > 0
  if (!hasNotebook && !motifs.length) return undefined
  return { ...(hasNotebook && { notebook }), ...(motifs.length && { motifs }) }
}

/** Strip machine-generated preparation (`notebook` unless player-edited, and `motifs`). Returns `turn` unchanged
 *  when nothing needs stripping so callers can skip redundant commits. */
export const stripMachinePreparation = (turn: Turn): Turn => {
  const dropNotebook = turn.notebook !== undefined && !turn.notebookEdited
  const dropMotifs = turn.motifs !== undefined
  if (!dropNotebook && !dropMotifs) return turn
  const { notebook, motifs: _, ...rest } = turn
  return dropNotebook ? rest : { ...rest, notebook }
}

/** Shared echo/motif gate for both sleep-time motif extraction and polish consumption. */
export const echoEnabled = (echo: boolean | undefined): boolean => echo !== false

export const polishEchoEnabled = (echo: boolean | undefined, proseLength: number): boolean =>
  echoEnabled(echo) && proseLength >= FLOOR
