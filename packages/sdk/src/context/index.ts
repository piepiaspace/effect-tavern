// Context as plain calls: lookup, handoff and dream over a history handed in, and a context engine over a store the
// app keeps, each a promise that rejects with a `CapabilityError`.
import type {
  DreamInput,
  DreamResult,
  HandoffInput,
  HandoffOutput,
  LookupInput,
  LookupOutput,
  MemoryStorePort,
} from "./effect.ts"
import type { ModelCall } from "../asking.ts"
import { promised, type Cancel } from "../run.ts"
import * as E from "./effect.ts"

export type {
  DreamInput,
  DreamResult,
  HandoffInput,
  HandoffOutput,
  LookupInput,
  LookupOutput,
  MemoryStore,
  MemoryStoreJson,
  MemoryStorePort,
  NoteJson,
  TranscriptTurn,
} from "./effect.ts"
export { inMemoryContextPort } from "./effect.ts"

export const lookup = (input: LookupInput & ModelCall & Cancel): Promise<LookupOutput> =>
  promised(E.lookup(input), input)
export const compactHandoff = (input: HandoffInput & ModelCall & Cancel): Promise<HandoffOutput> =>
  promised(E.compactHandoff(input), input)
export const consolidateDream = (input: DreamInput & ModelCall & Cancel): Promise<DreamResult> =>
  promised(E.consolidateDream(input), input)

/** The memory capabilities over a store the app keeps: what the turn after `anchor` reads, the handoff of the branch up
 *  to it, and the notes its turns teach, written back to the store. */
export interface ContextEngine {
  readonly retrieve: (
    anchor: number | null,
    input: Omit<LookupInput, "turns" | "notes">,
    cancel?: Cancel,
  ) => Promise<LookupOutput>
  readonly compact: (
    anchor: number,
    input?: Omit<HandoffInput, "turns" | "priorHandoff">,
    cancel?: Cancel,
  ) => Promise<HandoffOutput>
  readonly consolidate: (
    anchor: number,
    input?: Omit<DreamInput, "turns" | "since" | "notes">,
    cancel?: Cancel,
  ) => Promise<DreamResult>
}

export const createContextEngine = (options: ModelCall & { readonly port: MemoryStorePort }): ContextEngine => {
  const engine = E.createContextEngine(options)
  return {
    retrieve: (anchor, input, cancel) => promised(engine.retrieve(anchor, input), cancel),
    compact: (anchor, input, cancel) => promised(engine.compact(anchor, input), cancel),
    consolidate: (anchor, input, cancel) => promised(engine.consolidate(anchor, input), cancel),
  }
}
