import { Effect, JsonPatch, JsonSchema, Schema, SchemaRepresentation } from "effect"
import { type Model, fake, runStageTools, stageTool } from "@effect-tavern/provider"
import { type HostTools, prepareSandbox, SandboxError } from "../src/sandbox/index.ts"

export const Scenario = Schema.Struct({
  id: Schema.String,
  phase: Schema.Literals(["record", "direct"]),
  prompt: Schema.String,
  state: Schema.Json,
  lore: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  history: Schema.optionalKey(Schema.Array(Schema.Json)),
  // Optional schema of the committed state or director output.
  resultSchema: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  expected: Schema.optionalKey(Schema.Json),
  replay: Schema.optionalKey(Schema.Array(Schema.Struct({ code: Schema.String, finish: Schema.Boolean }))),
})
type Scenario = typeof Scenario.Type
const envelope = Schema.decodeUnknownSync(
  Schema.Struct({ kind: Schema.Literals(["inspect", "commit"]), value: Schema.Json }),
)

export async function evaluateScenario(
  sandbox: Awaited<ReturnType<typeof prepareSandbox>>,
  scenario: Scenario,
  model?: Model,
) {
  let round = 0
  if (!model && !scenario.replay?.length) throw new Error(`${scenario.id}: replay requires scripted rounds`)
  const upstream =
    model ??
    fake(() => {
      const step = scenario.replay?.[round++]
      if (!step) throw new Error("Replay ran out of rounds")
      return {
        text: "",
        toolCalls: [
          { name: "run_code", input: { code: step.code } },
          ...(step.finish ? [{ name: "finish", input: {} }] : []),
        ],
      }
    })
  const lore = scenario.lore ?? {}
  const host: HostTools = {
    "state.get": () => scenario.state,
    "lore.catalog": () => Object.keys(lore),
    "lore.read": ([ids]) => {
      if (!Array.isArray(ids) || ids.length > 8) throw new Error("Expected an array of at most eight IDs")
      return Object.fromEntries(
        ids.map((id) => {
          if (typeof id !== "string" || !Object.hasOwn(lore, id)) throw new Error("Unavailable resource")
          return [id, lore[id]]
        }),
      )
    },
    "history.recent": ([count = 3]) => {
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > 10)
        throw new Error("Expected 1–10 turns")
      return (scenario.history ?? []).slice(-count)
    },
  }
  const codec =
    scenario.resultSchema &&
    SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(scenario.resultSchema))
  let committed: Schema.Json | undefined
  const runs: { code: string; calls: readonly unknown[]; console: readonly string[]; error?: string }[] = []
  const started = performance.now()
  const outcome = await Effect.runPromise(
    runStageTools(
      upstream,
      [
        {
          role: "system",
          content: [
            "You are running one off-stage roleplay task. Use run_code with a JS or TS function body.",
            "Available: await host.state.get(), await host.lore.catalog(), await host.lore.read(ids), await host.history.recent(n).",
            "Return {kind:'inspect',value:excerpt} to read selected material on the next model step.",
            "Return {kind:'commit',value:result} to stage the final result. When committing, also call finish({}) last in the same step.",
            scenario.phase === "record"
              ? "Return the complete updated state as result."
              : "Return an object containing direction (string) as result.",
            ...(scenario.resultSchema ? ["Result schema: " + JSON.stringify(scenario.resultSchema)] : []),
          ].join("\n"),
        },
        { role: "user", content: scenario.prompt },
      ],
      {
        tools: {
          run_code: stageTool(
            Schema.Struct({ code: Schema.String }),
            "Run isolated JavaScript to inspect material or stage a final result.",
            async ({ code }, { signal }) => {
              committed = undefined
              try {
                const result = await sandbox.runCodeMode(code, host, signal)
                runs.push({ code, calls: result.calls, console: result.console })
                const { kind, value } = envelope(result.value)
                if (kind === "inspect") return { ok: true, value }
                if (
                  scenario.phase === "direct" &&
                  !(value && typeof value === "object" && "direction" in value && typeof value.direction === "string")
                )
                  throw new TypeError("Expected a string direction")
                if (codec)
                  Schema.decodeUnknownSync(codec as Schema.Codec<Schema.Json>)(value, { onExcessProperty: "error" })
                committed = value
                return { ok: true, value: { staged: true } }
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                if (error instanceof SandboxError)
                  runs.push({ code, calls: error.calls, console: error.console, error: message })
                else if (runs.at(-1)?.code === code) runs[runs.length - 1].error = message
                return { ok: false, code: "invalid_script_result", message }
              }
            },
          ),
          finish: stageTool(Schema.Struct({}), "Finish with the staged result.", async () =>
            committed === undefined
              ? { ok: false, code: "missing_commit", message: "A successful commit is required." }
              : { ok: true, value: committed },
          ),
        },
        completion: { tool: "finish" },
        budget: { maxSteps: 3, timeoutMs: 120000 },
      },
    ),
  )
  const completed = outcome.status === "completed"
  return {
    id: scenario.id,
    phase: scenario.phase,
    mode: model ? "model" : "replay",
    status: outcome.status,
    steps: outcome.trace.length,
    usage: outcome.usage,
    ms: Math.round(performance.now() - started),
    runs,
    ...(completed
      ? {
          value: committed,
          ...(scenario.phase === "record" ? { patches: JsonPatch.get(scenario.state, committed!) } : {}),
          ...(scenario.expected === undefined
            ? {}
            : {
                matched: !JsonPatch.get(scenario.expected, committed!).length,
              }),
        }
      : { reason: outcome.reason }),
  }
}
