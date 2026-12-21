import { Schema } from "effect"
import { defineOp } from "../catalog/op.ts"
import { narrateCompiler, offstageCompiler } from "./compile-prompt.ts"
import { CompiledPromptJson } from "./prompt.ts"

export const promptNarrateOp = /* @__PURE__ */ defineOp({
  ...narrateCompiler,
  title: "Compile a narrate document",
  description:
    "Compile a narrate document from a complete card, player input and supplied context without a model call. Use prompt.preview for current shelf settings.",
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
    "Compile a lookup, polish, record, theater or dream document from stage-specific input without calling a model. Returns skipped with a reason when no call is needed.",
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
