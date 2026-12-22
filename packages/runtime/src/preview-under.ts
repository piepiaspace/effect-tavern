// What a preview says beside the request it compiled (preview.ts, catalog prompt.preview): the pack and the persona it was compiled under, each with
// where it came from (the player's pick for the card, their default, the card's own) or that there is none and why, as a
// new story of the card would take them (server library-picks.ts, the same rule the story's creation snapshots); and the
// request's size in the unit the harness budgets in (tokens.ts), beside the recent transcript's against the player's
// ceiling, which bounds that transcript alone, never the card or the rest of the request (budget.ts).
import { Schema } from "effect"
import type { WindowView } from "./budget.ts"
import { personaLabel, wornPersona, type Card } from "./card.ts"
import type { Rows } from "./layer.ts"
import { nameOk } from "./names.ts"
import { tokens } from "./tokens.ts"

export const PackUnder = Schema.Union([
  Schema.Struct({ id: Schema.String, name: Schema.String, from: Schema.Literals(["pick", "default"]) }),
  Schema.Struct({ none: Schema.String }),
]).annotate({
  description:
    "The writing pack: from pick, the one the player picked for this card; from default, the player's default pack. Or none, and why.",
})
export type PackUnder = typeof PackUnder.Type

export const PersonaUnder = Schema.Union([
  Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    label: Schema.optionalKey(Schema.String),
    from: Schema.Literals(["card", "pick", "default"]),
  }),
  Schema.Struct({ none: Schema.String }),
]).annotate({
  description:
    "The active persona from the card, the player's pick or their default. Its name binds {{user}}. An unnamed persona may have a display label. Otherwise, none and why.",
})
export type PersonaUnder = typeof PersonaUnder.Type

export const RequestSize = Schema.Struct({
  tokens: Schema.Int.annotate({
    description:
      "The whole request (its messages and the delivery tool's description), estimated as the harness counts.",
  }),
  transcript: Schema.Struct({ tokens: Schema.Int, ceiling: Schema.NullOr(Schema.Int) }).annotate({
    description:
      "The recent transcript the narrator rereads, and the player's ceiling on it (null: none). The ceiling bounds this alone: the card, its lore and the rest of the request are not held to it.",
  }),
})
export type RequestSize = typeof RequestSize.Type

export const packUnder = ({ pack, local }: Rows): PackUnder => {
  if (pack) return { id: pack.id, name: pack.name, from: local?.pack === undefined ? "default" : "pick" }
  if (local?.pack === null) return { none: "the player set this card to no pack" }
  if (local?.pack !== undefined) return { none: `the pack the player picked for this card, ${local.pack}, is gone` }
  return { none: "the player has no default pack and picked none for this card, so a new story of it has none" }
}

export const personaUnder = (card: Card, rows: Rows): PersonaUnder => {
  const { persona, useCard } = wornPersona(card, rows.persona)
  if (persona) {
    const name = persona.name && nameOk(persona.name) && persona.name.trim()
    const label = !name && personaLabel(persona)
    const identity = name ? { name } : label ? { label } : {}
    if (useCard) return { ...identity, from: "card" }
    const picked = rows.persona
    return { ...(picked?.id && { id: picked.id }), ...identity, from: picked?.yields ? "default" : "pick" }
  }
  if (card.hasPlayerCharacter === false) return { none: "the card has no player character" }
  if (rows.persona === null) return { none: "the player set this card to no persona" }
  return { none: "the player has no default persona and picked none for this card" }
}

/** A message part's text as it goes out: its text, a tool call's input, a tool result's value. */
const partText = (part: unknown): string => {
  if (part === null || typeof part !== "object") return ""
  const p = part as {
    readonly text?: unknown
    readonly input?: unknown
    readonly output?: { readonly value?: unknown }
  }
  if (typeof p.text === "string") return p.text
  if (p.input !== undefined) return JSON.stringify(p.input)
  const value = p.output?.value
  return typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value)
}

export const requestSize = (
  messages: readonly { readonly content: unknown }[],
  tool: { readonly description: string } | undefined,
  window: WindowView,
): RequestSize => ({
  tokens: tokens(
    [
      ...messages.map((m) =>
        typeof m.content === "string" ? m.content : Array.isArray(m.content) ? m.content.map(partText).join("\n") : "",
      ),
      tool?.description ?? "",
    ].join("\n"),
  ),
  transcript: { tokens: window.cut.tokens, ceiling: window.budget.ceiling },
})
