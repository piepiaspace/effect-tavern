// Record, theater and divert as plain calls: each a promise that rejects with a `CapabilityError`.
import type { ModelCall } from "../asking.ts"
import { plain } from "../run.ts"
import * as E from "./effect.ts"
import type {
  DivertInput,
  DivertOutput,
  RecordInput,
  RecordOutput,
  TheaterInput,
  TheaterJudgeInput,
  TheaterJudgeOutput,
  TheaterOutput,
} from "./effect.ts"

export type {
  DivertInput,
  DivertOutput,
  RecordInput,
  RecordOutput,
  TheaterInput,
  TheaterJudgeInput,
  TheaterJudgeOutput,
  TheaterOutput,
} from "./effect.ts"

export const record = plain<RecordInput & ModelCall, RecordOutput>(E.record)
export const theater = plain<TheaterInput & ModelCall, TheaterOutput>(E.theater)
export const judgeTheaters = plain<TheaterJudgeInput & ModelCall, TheaterJudgeOutput>(E.judgeTheaters)
export const divert = plain<DivertInput & ModelCall, DivertOutput>(E.divert)
