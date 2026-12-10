import { parseArgs } from "node:util"
import { bind, normalize } from "@effect-tavern/provider"
import { Schema } from "effect"
import { evaluateScenario, Scenario } from "../support/sandbox-bench.ts"
import { prepareBunSandbox } from "../../server/src/sandbox-host.ts"

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    help: { type: "boolean" },
    example: { type: "boolean" },
    input: { type: "string" },
    replay: { type: "boolean" },
    model: { type: "string" },
    format: { type: "string" },
    endpoint: { type: "string" },
    "key-env": { type: "string" },
  },
})
if (values.help || !Object.keys(values).length) {
  console.log(
    [
      "bun run sandbox:bench --example > scenarios.json",
      "bun run sandbox:bench --input scenarios.json --replay",
      "bun run sandbox:bench --input scenarios.json --model MODEL --format FORMAT --endpoint URL --key-env ENV_NAME",
      "Formats: anthropic, gemini, openai-compatible. Output: one JSON report per scenario.",
      "Edit prompt, state, lore, history, resultSchema and expected to evaluate your own material.",
    ].join("\n"),
  )
} else if (values.example) {
  console.log(
    JSON.stringify(
      [
        {
          id: "record",
          phase: "record",
          prompt: "The character handed back one key. Record the remaining count.",
          state: { keys: 2 },
          expected: { keys: 1 },
          replay: [
            { code: "const s = await host.state.get(); s.keys--; return {kind:'commit',value:s}", finish: true },
          ],
        },
        {
          id: "direct",
          phase: "direct",
          prompt: "Read the harbor entry and give one short direction.",
          state: {},
          lore: { harbor: "渡口已经封航。" },
          replay: [
            { code: "return {kind:'inspect',value:await host.lore.read(['harbor'])}", finish: false },
            { code: "return {kind:'commit',value:{direction:'让来客发现渡口封航。'}}", finish: true },
          ],
        },
      ],
      null,
      2,
    ),
  )
} else {
  if (!values.input || Boolean(values.replay) === Boolean(values.model))
    throw new Error("Provide --input and either --replay or --model")
  const cases = Schema.decodeUnknownSync(Schema.Array(Scenario))(await Bun.file(values.input).json())
  const model = (() => {
    if (!values.model) return undefined
    const format = Schema.decodeUnknownSync(Schema.Literals(["anthropic", "gemini", "openai-compatible"]))(
      values.format,
    )
    if (!values.endpoint || !values["key-env"]) throw new Error("--endpoint and --key-env are required")
    const key = process.env[values["key-env"]]
    if (!key) throw new Error("The selected credential environment variable is empty")
    return bind({
      id: values.model,
      model: values.model,
      format,
      endpoint: normalize(format, values.endpoint),
      credential: { type: "api_key", key },
    })
  })()
  const sandbox = await prepareBunSandbox()
  for (const scenario of cases) {
    try {
      const result = await evaluateScenario(sandbox, scenario, model)
      console.log(JSON.stringify({ model: values.model, ...result }))
      if (result.status !== "completed" || ("matched" in result && result.matched === false)) process.exitCode = 1
    } catch (cause) {
      console.log(
        JSON.stringify({
          id: scenario.id,
          model: values.model,
          status: "failed",
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      )
      process.exitCode = 1
    }
  }
}
