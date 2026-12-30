import type { Message } from "@effect-tavern/provider/src/call.ts"
import { tokens, tokenUnits } from "@effect-tavern/provider/src/tokens.ts"
import type { BudgetExhaustedReason, ToolLoopBudget } from "@effect-tavern/provider/src/tool-events.ts"
import { toolJsonSchema, type LoopTool } from "@effect-tavern/provider/src/tools.ts"
import type { AgentTool } from "./types.ts"

export const DEFAULT_TOOL_EXEC_MS = 30_000
/** An outside tool's one clock. It has no idle one: the MCP client passes on no progress, so silence says nothing. */
export const DEFAULT_EXTERNAL_TOOL_EXEC_MS = 180_000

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

/** Validate that every defined numeric budget cap is a positive safe integer. */
export const validateBudget = (budget: ToolLoopBudget): void => {
  for (const [key, value] of Object.entries(budget)) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error(`${key} must be a positive safe integer`)
  }
}

/** Tool schemas are frozen across the run. Resolve and count them once, only for runs budgeting their input. */
export const inputGuard = async (
  budget: ToolLoopBudget,
  tools?: Readonly<Record<string, Pick<AgentTool, "description" | "inputSchema">>>,
) => {
  const { maxStepInputTokens, maxTotalInputTokens } = budget
  const definitions = await Promise.all(
    Object.entries(tools ?? {}).map(async ([name, tool]) => ({
      name,
      description: tool.description,
      inputSchema: await toolJsonSchema(tool.inputSchema as LoopTool["inputSchema"]),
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
