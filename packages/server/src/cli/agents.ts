import { AgentDelta } from "@effect-tavern/runtime/src/agents/definition.ts"
import { type Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

export const agentCommand = <R>(world: World, hosted: Hosted<R>) => {
  const id = Argument.String("id")
  const print = (value: unknown, json: boolean) =>
    world.out.write(JSON.stringify(value, null, json ? undefined : 2) + "\n")
  const list = Command.make("list", {}, () =>
    hosted(async (host, c) => {
      const agents = await host.agents.list()
      if (c.json) return print(agents, true)
      for (const a of agents) {
        const model = a.model ? a.model.provider + "/" + a.model.model : "env"
        world.out.write([a.definition.id, model, a.modelSource ?? "", a.permission].join("\t") + "\n")
      }
    }),
  )
  const show = Command.make("show", { id, work: Flag.String("work").pipe(Flag.optional) }, ({ id, work }) =>
    hosted(async (host, c) => {
      const role = await host.agents.get(id)
      print({ ...role, instructions: await host.agents.instructions(id, Option.getOrUndefined(work)) }, c.json)
    }),
  )
  const set = Command.make(
    "set",
    {
      id,
      delta: Argument.String("delta").pipe(
        Argument.withDescription(
          "every override of the role as one JSON object; one left out is cleared, so {} clears them all, its model too",
        ),
      ),
      rev: Flag.String("rev").pipe(Flag.optional),
    },
    ({ id, delta, rev }) =>
      hosted(async (host, c) => {
        let value: AgentDelta
        try {
          value = Schema.decodeUnknownSync(AgentDelta, { onExcessProperty: "error" })(JSON.parse(delta))
        } catch (error) {
          throw new InvalidRequest({ message: `Invalid agent delta: ${String(error)}` })
        }
        const expected = Option.isSome(rev) ? rev.value : (await host.agents.get(id)).revision
        const result = await host.agents.set(id, value, expected)
        print(
          result.find((a) => a.definition.id === id),
          c.json,
        )
      }),
  )
  return Command.make("agent").pipe(
    Command.withDescription("Inspect and configure agent roles"),
    Command.withSubcommands([list, show, set]),
  )
}
