// The provider/runtime seam. The backend reports measurements; a caller owns its decision thresholds.
import type { Effect } from "effect"
import type { ModelError, Usage } from "./call.ts"
import type { DecisionConfig } from "./decision.ts"

export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [k: string]: JsonValue }
export type DecisionStatePart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "json"; readonly value: JsonValue }
export type DecisionState = string | { readonly [k: string]: JsonValue } | readonly DecisionStatePart[]
export type DecisionMode = DecisionConfig["mode"]

export type BooleanQuestion = {
  readonly type: "boolean"
  readonly instructions: string
  readonly criteria?: { readonly true?: string; readonly false?: string }
}
export type ChoiceQuestion<O extends string = string> = {
  readonly type: "choice"
  readonly instructions: string
  readonly criteria: Readonly<Record<O, string | null>>
}
export type ScoreQuestion = {
  readonly type: "score"
  readonly instructions: string
  readonly criteria: readonly [string, string, ...string[]]
}
export type Question = BooleanQuestion | ChoiceQuestion | ScoreQuestion
export type BooleanAnswer = { readonly type: "boolean"; readonly probability: number; readonly confidence?: number }
export type ChoiceAnswer<O extends string = string> = {
  readonly type: "choice"
  readonly choice: O
  readonly probabilities?: Readonly<Record<O, number>>
  readonly confidence?: number
}
export type ScoreAnswer = {
  readonly type: "score"
  readonly score: number
  readonly scale: number
  readonly normalized: number
  readonly probabilities?: Readonly<Record<string, number>>
  readonly confidence?: number
}
export type DecisionAnswer = BooleanAnswer | ChoiceAnswer | ScoreAnswer
export type AnswerOf<Q extends Question> = Q extends BooleanQuestion
  ? BooleanAnswer
  : Q extends ChoiceQuestion<infer O>
    ? ChoiceAnswer<O>
    : ScoreAnswer
export type Questions = Readonly<Record<string, Question>>
export interface DecisionResult<Q extends Questions = Questions> {
  readonly answers: { readonly [K in keyof Q]: AnswerOf<Q[K]> }
  readonly usage: Usage
}
export interface BoundDecision {
  readonly modelId: string
  readonly mode: DecisionMode
  decide<const Q extends Questions>(
    state: DecisionState,
    questions: Q,
    options?: { readonly maxRetries?: number },
  ): Effect.Effect<DecisionResult<Q>, ModelError>
}
