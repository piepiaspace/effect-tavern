import {
  compileNativeDecision,
  ConnectionError,
  decisionUrl,
  normalize,
  type CompileOptions,
  type DecisionConnection,
  type Format,
  type ModelEntry,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"

const FORMATS: readonly Format[] = ["anthropic", "openai-compatible", "gemini"]

export function modelEntry(p: Provider, id: ModelEntry["id"]) {
  const entry = p.models.find((m) => m.id === id)
  if (!entry) throw new ConnectionError({ code: "provider-no-model", message: `provider "${p.name}": no model ${id}` })
  return entry
}

/** Build an in-memory provider targeting `targetFormat` over one of `p`'s already-saved endpoints (never an arbitrary URL). */
export function providerForFormatTest(
  p: Provider,
  model: string | undefined,
  options: { readonly format?: Format; readonly endpoint?: Format },
): { readonly provider: Provider; readonly format: Format } {
  const entry = model !== undefined ? p.models.find((m) => m.id === model) : undefined
  const targetFormat = options.format ?? entry?.format ?? p.defaultFormat
  const configured = FORMATS.filter((f) => p.endpoints[f]?.url.trim())
  let sourceFormat: Format
  if (options.endpoint !== undefined) {
    if (!p.endpoints[options.endpoint]?.url.trim())
      throw new ConnectionError({
        code: "provider-no-endpoint",
        message: `provider "${p.name}": no ${options.endpoint} endpoint`,
      })
    sourceFormat = options.endpoint
  } else if (p.endpoints[targetFormat]?.url.trim()) sourceFormat = targetFormat
  else if (p.endpoints[p.defaultFormat]?.url.trim()) sourceFormat = p.defaultFormat
  else if (configured.length === 1) sourceFormat = configured[0]
  else
    throw new ConnectionError({
      code: "provider-no-endpoint",
      message:
        configured.length === 0
          ? `provider "${p.name}": no ${targetFormat} endpoint`
          : `provider "${p.name}": no ${targetFormat} endpoint; specify endpoint (${configured.join(", ")}) to test another saved address`,
    })
  const saved = p.endpoints[sourceFormat]!
  let url = saved.url
  if (sourceFormat !== targetFormat) {
    try {
      url = normalize(sourceFormat, saved.url, saved.exactPrefix ? "exact-prefix" : "infer").url
    } catch {
      // keep saved.url so targetFormat can parse an operation URL pasted under the wrong format slot
    }
  }
  return {
    format: targetFormat,
    provider: {
      ...p,
      enabled: true,
      defaultFormat: targetFormat,
      endpoints: {
        [targetFormat]: { url, ...(saved.exactPrefix !== undefined && { exactPrefix: saved.exactPrefix }) },
      },
    },
  }
}

export function decisionConnection(config: DecisionConnection, secret: Secret | undefined, options: CompileOptions) {
  return {
    model: compileNativeDecision(config, secret, options),
    url: decisionUrl(config),
  }
}
