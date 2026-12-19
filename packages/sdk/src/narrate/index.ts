// Narrate as plain calls: a promise of what it gave, or its frames as an async iterable (each delta as it is written,
// then the output). Either rejects with (or throws) a `CapabilityError`.
import { Stream } from "effect"
import type { ModelCall } from "../asking.ts"
import { promised, type Cancel } from "../run.ts"
import * as E from "./effect.ts"
import type { NarrateFrame, NarrateInput, NarrateOutput } from "./effect.ts"

export type { NarrateFrame, NarrateInput, NarrateOutput } from "./effect.ts"

export const narrate = (input: NarrateInput & ModelCall & Cancel): Promise<NarrateOutput> =>
  promised(E.narrate(input), input)

/** Stopping the iteration (a `break`) cancels the narration. */
export const narrateStream = (input: NarrateInput & ModelCall): AsyncIterable<NarrateFrame> =>
  Stream.toAsyncIterable(E.narrateStream(input))
