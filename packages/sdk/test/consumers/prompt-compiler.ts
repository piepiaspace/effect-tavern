// Level 2, an outside app's narrate document: a card and a history it keeps, compiled with no model, no story and no
// store.
import { compileNarratePrompt, type NarratePromptRequest } from "@effect-tavern/sdk/prompt"

export const documentFor = (
  card: NarratePromptRequest["card"],
  history: readonly { role: "user" | "assistant"; text: string }[],
  line: string,
) => compileNarratePrompt({ card, history: [...history], input: { text: line }, wire: { format: "anthropic" } })
