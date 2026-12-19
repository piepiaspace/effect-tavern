// Polish as a plain call: `await polish({ prose, pack, recentProse, model })`, on the caller's model or a tavern's.
// It rejects with a `CapabilityError`.
import type { ModelCall } from "../asking.ts"
import { plain } from "../run.ts"
import * as E from "./effect.ts"
import type { PolishInput, PolishOutput } from "./effect.ts"

export type { PolishInput, PolishOutput } from "./effect.ts"

export const polish = plain<PolishInput & ModelCall, PolishOutput>(E.polish)
