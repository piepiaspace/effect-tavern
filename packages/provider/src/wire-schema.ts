// What each wire takes of a request: its JSON Schemas, and who may speak after whom. A caller declares a tool or an answer
// once, in its own schema, and decodes what comes back with that one; what a vendor cannot read of it is settled here, on
// every request a compiled model sends (connection.ts `compile`), so no caller has a format to think of.
import { wrapLanguageModel, type LanguageModel } from "ai"
import { inlineRefs } from "./json-schema.ts"
import type { Format } from "./url.ts"

type Schema = Record<string, unknown>
const lowered = new WeakMap<object, Schema>()

/** Gemini answers 400 to a `$ref` loop of required fields ("ref loops are only supported if they include optional or
 *  nullable property values, or a potentially-zero-length array items"), and Chat Completions gateways differ in which
 *  references they read: both get none. Claude reads them; @ai-sdk/anthropic puts a recursive answer in a tool. */
export const wireSchema = <S extends object>(format: Format, schema: S): S => {
  if (format === "anthropic") return schema
  let hit = lowered.get(schema)
  if (!hit) lowered.set(schema, (hit = inlineRefs(schema as Schema)))
  return hit as S
}

type Prompt = Parameters<Extract<LanguageModel, { specificationVersion: "v4" }>["doGenerate"]>[0]["prompt"]
type Said = Extract<Prompt[number], { role: "assistant" }>
/** The assistant's neighbouring messages as one, a blank line between their texts. A relay's chat template may refuse two
 *  in a row (a hat's line after a reply, or before its handshake); @ai-sdk/anthropic and wire-body.ts join
 *  them on the other two wires, where a message is a list of parts. */
export const oneVoice = (prompt: Prompt): Prompt => {
  const out: Prompt = []
  for (const m of prompt) {
    const last = out.at(-1)
    if (m.role !== "assistant" || last?.role !== "assistant") {
      out.push(m)
      continue
    }
    const spoke = last.content.some((p) => p.type === "text" && p.text)
    const next = m.content.findIndex((p) => p.type === "text" && p.text)
    const content = m.content.map((p, i): Said["content"][number] =>
      spoke && i === next && p.type === "text" ? { ...p, text: `\n\n${p.text}` } : p,
    )
    out[out.length - 1] = { ...last, content: [...last.content, ...content] }
  }
  return out
}

/** `model`, sending every tool's and every answer's schema as `format` takes it, and to a relay a prompt whose assistant
 *  speaks once at a time. */
export const onWire = (format: Format, model: Exclude<LanguageModel, string>): LanguageModel =>
  wrapLanguageModel({
    model: model,
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => ({
        ...params,
        ...(format === "openai-compatible" && { prompt: oneVoice(params.prompt) }),
        ...(params.tools && {
          tools: params.tools.map((tool) =>
            tool.type === "function" ? { ...tool, inputSchema: wireSchema(format, tool.inputSchema) } : tool,
          ),
        }),
        ...(params.responseFormat?.type === "json" &&
          params.responseFormat.schema && {
            responseFormat: {
              ...params.responseFormat,
              schema: wireSchema(format, params.responseFormat.schema),
            },
          }),
      }),
    },
  })
