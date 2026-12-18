// Polish as a plain call: `await polish({ prose, pack, recentProse, model })`, on the caller's model or a tavern's.
// It rejects with a `CapabilityError`.
import { promised, type Cancel, type ModelCall } from "../run.ts"
import * as E from "./effect.ts"
import type { PolishInput, PolishOutput } from "./effect.ts"

export type { PolishInput, PolishOutput } from "./effect.ts"

export const polish = (input: PolishInput & ModelCall & Cancel): Promise<PolishOutput> =>
  promised(E.polish(input), input)
