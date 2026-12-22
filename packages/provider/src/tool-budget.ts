import { asSchema, type ToolSet } from "ai"
import type { Message } from "./call.ts"
import { tokens, tokenUnits } from "./tokens.ts"
import type { BudgetExhaustedReason, ToolLoopBudget } from "./tool-events.ts"
import { toolResultOutput, type ToolResult } from "./tool-result.ts"

const messageTokenUnits = new WeakMap<Message, number>()

const unitsOfMessage = (m: Message): number => {
  if (m !== null && typeof m === "object") {
    let u = messageTokenUnits.get(m)
    if (u === undefined) {
      u = tokenUnits(JSON.stringify(m) ?? "null")
      messageTokenUnits.set(m, u)
    }
    return u
  }
  return tokenUnits(JSON.stringify(m) ?? "null")
}

/** Exact token estimate for `JSON.stringify(messages)` using cached per-message integer twentieths. */
export const messagesTokens = (messages: readonly Message[]): number => {
  // '[' (6) + ']' (6) + ',' (6) between elements
  let units = 12 + (messages.length > 1 ? 6 * (messages.length - 1) : 0)
  for (let i = 0; i < messages.length; i++) units += unitsOfMessage(messages[i])
  return Math.round(units / 20)
}

/** The schemas are stable across the run. Resolve and count them once, only for runs budgeting their input. */
export const inputGuard = async (budget: ToolLoopBudget, tools?: ToolSet) => {
  const { maxStepInputTokens, maxTotalInputTokens } = budget
  const definitions = await Promise.all(
    Object.entries(tools ?? {}).map(async ([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: await asSchema(tool.inputSchema).jsonSchema,
    })),
  )
  const overhead = definitions.length ? tokens(JSON.stringify(definitions)) : 0
  return (messages: readonly Message[], used: number): BudgetExhaustedReason | undefined => {
    const estimate = overhead + messagesTokens(messages)
    if (maxStepInputTokens !== undefined && estimate > maxStepInputTokens) return "step_input_tokens"
    if (maxTotalInputTokens !== undefined && used + estimate > maxTotalInputTokens) return "total_input_tokens"
    return undefined
  }
}

const encoder = new TextEncoder()
export const checkedResult = (result: ToolResult, limit = 16_384): ToolResult =>
  encoder.encode(toolResultOutput(result).value).byteLength > limit
    ? { ok: false, code: "result_too_large", message: `Tool result exceeds ${limit} bytes. Request a smaller result.` }
    : result
