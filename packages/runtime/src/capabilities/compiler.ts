import { Schema } from "effect"
import { defineOp } from "../catalog/op.ts"
import { narrateCompiler, offstageCompiler } from "./compile-prompt.ts"
import { CompiledPromptJson } from "./prompt.ts"

export const promptNarrateOp = /* @__PURE__ */ defineOp({
  ...narrateCompiler,
  title: "Compile a narrate document",
  description:
    "The narrate document a card would send for a turn, compiled with no model: the card whole (cards.read gives one), the player's line as input.text, and the history, state text and player's rows when they matter. By a card's id, under the player's own settings: prompt.preview.",
  output: CompiledPromptJson,
  effects: {},
  tier: "deferred",
  example: {
    card: {
      id: "gate",
      fiction: [{ id: "keeper", text: "A keeper guards the gate." }],
      greetings: [],
      lore: [],
      guard: [],
    },
    history: [{ role: "assistant", text: "The gate is shut." }],
    input: { text: "I knock." },
  },
})

export const promptOffstageOp = /* @__PURE__ */ defineOp({
  ...offstageCompiler,
  title: "Compile an off-stage document",
  description:
    "The document an off-stage stage (lookup, polish, record, theater, dream) would send, compiled with no model. Give the stage and its own input. If it needs no call, skipped explains why.",
  output: Schema.Struct({
    slot: Schema.optionalKey(Schema.String),
    messages: Schema.Array(Schema.Json),
    skipped: Schema.optionalKey(Schema.String),
  }),
  effects: {},
  tier: "deferred",
  example: {
    stage: "lookup",
    input: {
      card: {
        id: "gate",
        fiction: [{ id: "keeper", text: "A keeper guards the gate." }],
        greetings: [],
        lore: [],
        guard: [],
      },
      input: { text: "Where is the well?" },
    },
  },
})
