import { Schema } from "effect"
import { ChoiceQuestion, type ChatAnswer, type ChatQuestion } from "./chat-protocol.ts"

export const ASK_USER = "ask_user"
const distinct = (items: readonly { id: string }[]) => new Set(items.map((item) => item.id)).size === items.length
export const AskInput = Schema.Struct({ items: ChoiceQuestion.fields.items }).check(
  Schema.makeFilter(
    ({ items }) =>
      (distinct(items) && items.every((item) => distinct(item.options))) ||
      "Use distinct question ids and distinct option ids within each question",
  ),
)

/** A mismatched or stale reply cannot consume an open question. Free text can stand on its own. */
export const acceptsAnswer = (q: ChatQuestion, a: ChatAnswer) => {
  if (q.kind === "approval" || a.kind === "approval") return q.kind === a.kind
  if (a.dismissed) return Object.keys(a.answers).length === 0
  return (
    Object.keys(a.answers).length === q.items.length &&
    q.items.every(({ id, options, multiSelect }) => {
      if (!Object.hasOwn(a.answers, id)) return false
      const { selected, freeText } = a.answers[id]
      return (
        Boolean(selected.length || freeText?.trim()) &&
        (multiSelect || selected.length <= 1) &&
        new Set(selected).size === selected.length &&
        selected.every((value) => options.some((o) => o.id === value))
      )
    })
  )
}
