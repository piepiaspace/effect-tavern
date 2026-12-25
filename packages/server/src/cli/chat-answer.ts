import { ChatAnswer, type ChatQuestion, type ChoiceAnswer } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Option, Schema } from "effect"

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(ChatAnswer))
export const parseChatAnswer = (raw: string): Option.Option<ChatAnswer> => {
  if (raw === "yes" || raw === "no") return Option.some({ kind: "approval", approve: raw === "yes" })
  if (raw === "dismiss") return Option.some({ kind: "choice", dismissed: true, answers: {} })
  return decode(raw)
}

export const terminalAnswer = async (
  q: ChatQuestion,
  ask: () => Promise<string | undefined>,
  write: (s: string) => void,
): Promise<ChatAnswer> => {
  if (q.kind === "approval") {
    write(`${q.title} (${q.op}, ${q.because}) ${JSON.stringify(q.input)} — allow? [y/N/auto] `)
    const typed = ((await ask()) ?? "").trim().toLowerCase()
    return {
      kind: "approval",
      approve: ["y", "yes", "是", "auto"].includes(typed),
      ...(typed === "auto" && { enableAutoApply: true }),
    }
  }
  const answers: Record<string, ChoiceAnswer["answers"][string]> = Object.create(null)
  for (const item of q.items) {
    write(JSON.stringify(item.question) + "\n")
    for (const [i, o] of item.options.entries())
      write(
        `${i + 1}. ${JSON.stringify(o.label)}${o.recommended ? " *" : ""}${o.description ? " " + JSON.stringify(o.description) : ""}\n`,
      )
    while (true) {
      write(`${item.multiSelect ? "Numbers (1,2)" : "Number"} or :free text (blank dismisses) > `)
      const line = (await ask())?.trim()
      if (!line) return { kind: "choice", dismissed: true, answers: {} }
      if (line.startsWith(":")) {
        if (!line.slice(1).trim()) continue
        answers[item.id] = { selected: [], freeText: line.slice(1) }
      } else {
        const ids = line.split(",").map((s) => Number(s.trim()))
        if (
          (!item.multiSelect && ids.length > 1) ||
          new Set(ids).size !== ids.length ||
          ids.some((i) => !Number.isInteger(i) || !item.options[i - 1])
        )
          continue
        answers[item.id] = { selected: ids.map((i) => item.options[i - 1].id) }
      }
      break
    }
  }
  return { kind: "choice", answers }
}
