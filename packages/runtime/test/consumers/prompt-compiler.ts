// An outside app's narrate document: a card and a history it keeps, compiled with no model, no story and no store.
import { prompt, type NarratePromptRequest } from "../../src/capabilities/prompt.ts"

export const documentFor = (
  card: NarratePromptRequest["card"],
  history: readonly { role: "user" | "assistant"; text: string }[],
  line: string,
) => prompt({ card, history: [...history], input: { text: line }, wire: { format: "anthropic" } })
