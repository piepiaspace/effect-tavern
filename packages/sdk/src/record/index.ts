// Record and theater as plain calls: each a promise that rejects with a `CapabilityError`.
import { promised, type Cancel, type ModelCall } from "../run.ts"
import * as E from "./effect.ts"
import type {
  RecordInput,
  RecordOutput,
  TheaterInput,
  TheaterJudgeInput,
  TheaterJudgeOutput,
  TheaterOutput,
} from "./effect.ts"

export type {
  RecordInput,
  RecordOutput,
  TheaterInput,
  TheaterJudgeInput,
  TheaterJudgeOutput,
  TheaterOutput,
} from "./effect.ts"

export const record = (input: RecordInput & ModelCall & Cancel): Promise<RecordOutput> =>
  promised(E.record(input), input)

export const theater = (input: TheaterInput & ModelCall & Cancel): Promise<TheaterOutput> =>
  promised(E.theater(input), input)

export const judgeTheaters = (input: TheaterJudgeInput & ModelCall & Cancel): Promise<TheaterJudgeOutput> =>
  promised(E.judgeTheaters(input), input)
