// The JSON Schema each wire takes. A caller declares a tool or an answer once, in its own schema, and decodes what comes
// back with that one; what a vendor cannot read of it is settled here, on every request a compiled model sends
// (connection.ts `compile`), so no caller has a format to think of.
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

/** `model`, sending every tool's and every answer's schema as `format` takes it. */
export const onWire = (format: Format, model: Exclude<LanguageModel, string>): LanguageModel =>
  wrapLanguageModel({
    model: model,
    middleware: {
      specificationVersion: "v4",
      transformParams: async ({ params }) => ({
        ...params,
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
