// Narrate as plain calls: a promise of what it gave, or its frames as an async iterable (each delta as it is written,
// then the output). Either rejects with (or throws) a `CapabilityError`.
import type { ModelCall } from "../asking.ts"
import { plain, type Cancel } from "../run.ts"
import { iterated } from "../streaming.ts"
import * as E from "./effect.ts"
import type { NarrateFrame, NarrateInput } from "./effect.ts"

export type { NarrateFrame, NarrateInput, NarrateOutput } from "./effect.ts"

export const narrate = plain(E.narrate)

/** Stopping the iteration (a `break`) or aborting `signal` cancels the narration; an aborted iteration throws. */
export const narrateStream = (input: NarrateInput & ModelCall & Cancel): AsyncIterable<NarrateFrame> =>
  iterated(E.narrateStream(input), input)
