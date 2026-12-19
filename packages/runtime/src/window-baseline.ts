// The window a path's next turn stands on before its lookup (#350): the reading of its baseline request, made by the
// one request preparation (capabilities/narrate-request.ts) over what every request at the path carries whatever its
// turn looks up (derived.ts `window`). It decides which window-resident entries still hold and which notes have left
// the window (the lookup's view of them), when a dream follows the transcript out, and what a story's view shows. Read
// on every view and every turn, so it is kept per memo core by everything it reads: the assembly, the source's budget,
// hat and wire, and the path's turns themselves (a node amended in place is a new turn).
import type { Assembly } from "./assembly.ts"
import type { RequestReading, WindowBudget, WindowSource } from "./budget.ts"
import { prepareNarrate, type Candidates } from "./capabilities/narrate-request.ts"
import type { NarrateDocumentInput } from "./capabilities/prompt.ts"
import type { Turn } from "./journal.ts"

interface Kept {
  readonly A: Assembly
  readonly source: WindowSource
  readonly path: readonly Turn[]
  readonly reading: RequestReading
}
const KEPT = 8
const kept = new WeakMap<object, Kept[]>()

const sameBudget = (a: WindowBudget, b: WindowBudget) =>
  a.player === b.player &&
  a.from === b.from &&
  a.stride === b.stride &&
  a.model.context === b.model.context &&
  a.model.output === b.model.output
const sameSource = (a: WindowSource, b: WindowSource) =>
  sameBudget(a.budget, b.budget) &&
  (a.hat === b.hat || JSON.stringify(a.hat) === JSON.stringify(b.hat)) &&
  a.wire?.format === b.wire?.format &&
  a.wire?.prefill === b.wire?.prefill &&
  a.wire?.reasoningBack === b.wire?.reasoningBack
const samePath = (a: readonly Turn[], b: readonly Turn[]) => a.length === b.length && a.every((t, i) => t === b[i])

/** The baseline reading at `path`: the materials (the scene as the path leaves it, its permanent residents, the state,
 *  the storybook, the motifs; no line, no recall) and the candidates read only when nothing kept answers. */
export const baselineReading = (
  memo: object,
  A: Assembly,
  source: WindowSource,
  path: readonly Turn[],
  candidates: () => Candidates,
  materials: () => Omit<NarrateDocumentInput, "hat" | "wire" | "history" | "input">,
): RequestReading => {
  const list = kept.get(memo) ?? []
  kept.set(memo, list)
  const hit = list.find((k) => k.A === A && samePath(k.path, path) && sameSource(k.source, source))
  if (hit) return hit.reading
  const { reading } = prepareNarrate({
    materials: { ...materials(), hat: source.hat, wire: source.wire ?? {}, history: [], input: { text: "" } },
    candidates: candidates(),
    reading: "baseline",
  })
  list.unshift({ A, source, path, reading })
  list.length = Math.min(list.length, KEPT)
  return reading
}
