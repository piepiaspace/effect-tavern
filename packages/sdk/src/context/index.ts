// Context as plain calls: lookup and dream over a history the caller gives, and a context engine over a store the app
// keeps, each a promise that rejects with a `CapabilityError`.
import type { DreamInput, DreamResult, LookupInput, LookupOutput, MemoryStorePort } from "./effect.ts"
import type { ModelCall } from "../asking.ts"
import { plain, promised, type Cancel } from "../run.ts"
import * as E from "./effect.ts"

export type {
  DreamInput,
  DreamResult,
  LookupInput,
  LookupOutput,
  MemoryStore,
  MemoryStoreJson,
  MemoryStorePort,
  NoteJson,
  TranscriptTurn,
} from "./effect.ts"
export { inMemoryContextPort } from "./effect.ts"

export const lookup = plain(E.lookup)
export const consolidateDream = plain(E.consolidateDream)

/** The memory capabilities over a store the app keeps: what the turn after `anchor` reads, and the notes its turns
 *  teach, written back to the store. */
export interface ContextEngine {
  readonly retrieve: (
    anchor: number | null,
    input: Omit<LookupInput, "turns" | "notes">,
    cancel?: Cancel,
  ) => Promise<LookupOutput>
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
    consolidate: (anchor, input, cancel) => promised(engine.consolidate(anchor, input), cancel),
  }
}
