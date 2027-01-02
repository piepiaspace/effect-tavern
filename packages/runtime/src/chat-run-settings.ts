// What a turn runs on, read from the conversation's settings and the model it resolved to: the snapshot its node keeps,
// and the options its calls take. What a request says is chat-request.ts's.
import type { CallOptions, Model } from "@effect-tavern/provider/src/call.ts"
import { resolveEffort } from "@effect-tavern/provider/src/effort.ts"
import type { OnExchange } from "@effect-tavern/provider/src/exchange.ts"
import { utf8ToBytes } from "@noble/hashes/utils.js"
import type { ResolvedWork } from "./agents/resolve.ts"
import { EXCERPT_HEAD_CHARS, type ChatModelPair, type ChatRunSnapshot, type ChatSettings } from "./chat.ts"
import { head, wellFormed } from "./chat-fold.ts"
import { hatToolName, type Hat } from "./fragment.ts"
import { expand } from "./names.ts"
import { hashUtf8, type ObjectId } from "./storage.ts"

const CONTEXT_HOLE = /\{\{\s*context\s*\}\}/
const hatCallOptions = (hat: Hat | undefined): Pick<CallOptions, "deliver" | "toolChoice" | "deliverTool"> => {
  const name = hatToolName(hat)
  if (!hat || !name) return {}
  const own = (field: "description" | "param") => {
    const text = hat.tool?.[field]
    return text?.trim() && !(field === "description" && CONTEXT_HOLE.test(text))
      ? expand(text, { tool: name })
      : undefined
  }
  const [description, param] = [own("description"), own("param")]
  return {
    deliver: "tool",
    ...(hat.toolChoice && { toolChoice: hat.toolChoice }),
    deliverTool: { name, ...(description && { description }), ...(param && { param }) },
  }
}

const SYSTEM_PROMPT_INLINE_BYTES = 4 * 1024
const capOf = (n: number | undefined) => (n !== undefined && Number.isInteger(n) && n > 0 ? n : undefined)

/** Resolved run settings frozen onto a new node. */
export const runSnapshot = (
  s: ChatSettings,
  instructions: string | undefined,
  pair: ChatModelPair,
  model: Pick<Model, "effort" | "maxOutputTokens" | "format">,
  hat: Hat | undefined,
  tools: readonly string[],
  blobs: Map<ObjectId, string>,
  toolSurfaceFingerprint?: ObjectId,
  externalMcp?: ChatRunSnapshot["externalMcp"],
): ChatRunSnapshot => {
  const prompt = instructions?.trim() ? instructions : undefined
  const long = prompt !== undefined && utf8ToBytes(prompt).length > SYSTEM_PROMPT_INLINE_BYTES
  const hash = long ? hashUtf8(wellFormed(prompt)) : undefined
  if (hash) blobs.set(hash, wellFormed(prompt!))
  const effort = resolveEffort(model, s.effort)
  const cap = capOf(s.sampling?.maxOutputTokens ?? model.maxOutputTokens)
  const sampling = { ...s.sampling, ...(cap !== undefined && { maxOutputTokens: cap }) }
  return {
    provider: pair.provider,
    model: pair.model,
    format: model.format,
    mode: s.mode ?? "playground",
    ...(externalMcp?.length && { externalMcp }),
    ...(s.pack && { pack: s.pack }),
    ...(hat && { hat: hat.id }),
    hasSystemPrompt: prompt !== undefined,
    ...(prompt !== undefined && { systemPromptPreview: long ? head(prompt, EXCERPT_HEAD_CHARS) : prompt }),
    ...(hash && { systemPromptHash: hash }),
    ...(effort && { effort }),
    ...(Object.keys(sampling).length && { sampling }),
    windowCeiling: s.window?.ceiling ?? null,
    ...(tools.length && { activeTools: [...tools] }),
    ...(toolSurfaceFingerprint && { toolSurfaceFingerprint }),
  }
}

export const chatCallOptions = (s: ChatSettings, hat: Hat | undefined): CallOptions => {
  const { temperature, topP, maxOutputTokens, stopSequences } = s.sampling ?? {}
  const knobs = {
    ...(temperature !== undefined && { temperature }),
    ...(topP !== undefined && { topP }),
    ...(stopSequences?.length && { stopSequences: [...stopSequences] }),
  }
  return {
    name: "chat",
    ...(s.effort && { effort: s.effort }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(Object.keys(knobs).length && { sampling: knobs }),
    ...hatCallOptions(hat),
  }
}
export const inheritedOf = (model: Pick<Model, "effort" | "maxOutputTokens">) => {
  const cap = capOf(model.maxOutputTokens)
  return { ...(model.effort && { effort: model.effort }), ...(cap !== undefined && { maxOutputTokens: cap }) }
}
export interface ChatModels {
  /** `pair` bound; with none, whose setting it would have been (`own`) is what the refusal names. */
  readonly resolve: (
    pair: ChatModelPair | undefined,
    onExchange?: OnExchange,
    own?: Pick<ResolvedWork, "agent" | "work">,
  ) => { readonly pair: ChatModelPair; readonly model: Model; readonly sessionId?: string }
}
