// `tavern agent`: the roles and what each of their works runs on. A write is the settings page's (library-agent-writes.ts):
// held to the revision read here, and undone by the receipt it leaves (`tavern receipts`).
import { AgentDelta, WorkDelta } from "@effect-tavern/runtime/src/agents/definition.ts"
import { assignModel, editWorks, fillModel, languageWorks } from "@effect-tavern/runtime/src/agents/delta.ts"
import { resolveWork, type ResolvedAgent } from "@effect-tavern/runtime/src/agents/resolve.ts"
import type { AgentsWritten } from "@effect-tavern/runtime/src/api.ts"
import { ModelId, type Pair, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { type Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

const parsed = <A, I>(schema: Schema.Codec<A, I>, text: string, what: string): A => {
  try {
    return Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(JSON.parse(text))
  } catch (error) {
    throw new InvalidRequest({ message: `Invalid ${what}: ${error instanceof Error ? error.message : String(error)}` })
  }
}
/** One work of a role as it stands; a name that is none of them is answered with the ones it has. */
const workOf = (role: ResolvedAgent, work: string) => {
  if (!Object.hasOwn(role.definition.works, work))
    throw new InvalidRequest({
      message: `${role.definition.id} has no work ${work}: ${Object.keys(role.definition.works).join(", ")}`,
    })
  return resolveWork(role, work)
}
const named = (pair: Pair | undefined) => (pair ? `${pair.provider}/${pair.model}` : "-")

export const agentCommand = <R>(world: World, hosted: Hosted<R>) => {
  const id = Argument.String("id")
  const work = Flag.String("work").pipe(Flag.withDescription("one work of the role: narrate, polish…"), Flag.optional)
  const print = (value: unknown, json: boolean) =>
    world.out.write(JSON.stringify(value, null, json ? undefined : 2) + "\n")
  /** One line for each work a language model does: its role, its name, its model. */
  const lines = (roles: readonly ResolvedAgent[]) =>
    roles
      .flatMap((role) =>
        languageWorks(role.definition).map(
          (name) => `${role.definition.id}\t${name}\t${named(role.delta.works?.[name]?.model)}\n`,
        ),
      )
      .join("")

  const list = Command.make("list", {}, () =>
    hosted(async (host, c) => {
      const agents = await host.agents.list()
      if (c.json) return print(agents, true)
      world.out.write(lines(agents))
    }),
  ).pipe(Command.withDescription("List every role's works and the model each runs on"))

  const show = Command.make("show", { id, work }, ({ id, work }) =>
    hosted(async (host, c) => {
      const role = await host.agents.get(id)
      if (Option.isNone(work)) return print({ ...role, instructions: await host.agents.instructions(id) }, c.json)
      const own = workOf(role, work.value)
      const instructions = await host.agents.instructions(id, work.value)
      print({ ...own, revision: role.revision, instructions }, c.json)
    }),
  ).pipe(Command.withDescription("Show a role's settings and what it is told; with --work, one work's"))

  const set = Command.make(
    "set",
    {
      id,
      work,
      delta: Argument.String("delta").pipe(
        Argument.withDescription(
          "the role's settings whole, as one JSON object ({works, packs, knowledge, externalMcp}); with --work, that work's own ({model, effort, hat, userAdditions}), the rest of the role kept. One left out is cleared",
        ),
      ),
      rev: Flag.String("rev").pipe(
        Flag.withDescription("the revision the change was decided on; the role's as it stands when absent"),
        Flag.optional,
      ),
    },
    ({ id, work, delta, rev }) =>
      hosted(async (host, c) => {
        const own = Option.getOrUndefined(work)
        const asked = own === undefined ? parsed(AgentDelta, delta, "agent delta") : parsed(WorkDelta, delta, "work")
        const role = await host.agents.get(id)
        if (own !== undefined) workOf(role, own)
        const value = own === undefined ? (asked as AgentDelta) : editWorks(role, () => asked as WorkDelta, [own])
        const { agents, receipts } = await host.agents.set(
          id,
          value,
          Option.getOrElse(rev, () => role.revision),
        )
        print({ ...agents.find((a) => a.definition.id === id), receipts }, c.json)
      }),
  ).pipe(Command.withDescription("Write a role's settings whole; with --work, one work's"))

  /** One model onto many works of many roles, in one step. */
  const spread = (name: string, description: string, verb: typeof fillModel) =>
    Command.make(
      name,
      {
        provider: Flag.String("provider").pipe(Flag.withDescription("a provider this tavern has")),
        model: Flag.String("model").pipe(Flag.withDescription("a model that provider lists")),
        work,
        ids: Argument.String("id").pipe(Argument.withDescription("every role when none is named"), Argument.variadic()),
      },
      ({ provider, model, work, ids }) =>
        hosted(async (host, c) => {
          const edit = verb({ provider: ProviderId.make(provider), model: ModelId.make(model) })
          const roles = ids.length
            ? await Promise.all([...new Set(ids)].map((id) => host.agents.get(id)))
            : await host.agents.list()
          const only = Option.getOrUndefined(work)
          if (only !== undefined && ids.length) for (const role of roles) workOf(role, only)
          const writes = roles
            .filter((role) => only === undefined || Object.hasOwn(role.definition.works, only))
            .map((role) => ({
              id: role.definition.id,
              delta: editWorks(role, edit, only === undefined ? undefined : [only]),
              rev: role.revision,
            }))
          if (!writes.length) throw new InvalidRequest({ message: `no role has a work ${only}` })
          const written: AgentsWritten = await host.agents.setAll(writes)
          if (c.json) return print(written, true)
          world.out.write(lines(written.agents.filter((a) => writes.some((w) => w.id === a.definition.id))))
        }),
    ).pipe(Command.withDescription(description))

  return Command.make("agent").pipe(
    Command.withDescription("Inspect and configure agent roles, each work on its own model"),
    Command.withSubcommands([
      list,
      show,
      set,
      spread("fill", "Give one model to every work that has none", fillModel),
      spread("assign", "Set one model on every work, in place of the one each has", assignModel),
    ]),
  )
}
