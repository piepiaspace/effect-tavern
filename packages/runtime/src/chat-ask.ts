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

/** A mismatched or stale reply cannot consume an open question. Free text can stand on its own; a question the reply
 *  leaves out was skipped. */
export const acceptsAnswer = (q: ChatQuestion, a: ChatAnswer) => {
  if (q.kind === "approval" || a.kind === "approval") return q.kind === a.kind
  return Object.entries(a.answers).every(([id, { selected, freeText }]) => {
    const item = q.items.find((x) => x.id === id)
    return (
      item !== undefined &&
      Boolean(selected.length || freeText?.trim()) &&
      (item.multiSelect || selected.length <= 1) &&
      new Set(selected).size === selected.length &&
      selected.every((value) => item.options.some((o) => o.id === value))
    )
  })
}

/** The reply as the model reads it: the questions skipped are named, not left for it to miss. */
export const toldAnswer = (q: ChatQuestion, a: ChatAnswer) => {
  if (q.kind === "approval" || a.kind === "approval") return a
  const skipped = q.items.flatMap(({ id }) => (Object.hasOwn(a.answers, id) ? [] : [id]))
  return skipped.length ? { ...a, skipped } : a
}
