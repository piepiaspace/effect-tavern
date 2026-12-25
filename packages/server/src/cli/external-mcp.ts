import { ExternalMcpPayload, type ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { type Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>
export const externalMcpCommand = <R>(world: World, hosted: Hosted<R>) => {
  const id = Argument.String("id")
  const print = (json: boolean, result: ExternalMcpServer | readonly ExternalMcpServer[]) => {
    if (json) return world.out.write(JSON.stringify(result) + "\n")
    const servers = "id" in result ? [result] : result
    for (const s of servers) {
      const tools = s.listing?.tools ?? []
      world.out.write(
        [
          s.id,
          s.name,
          s.url,
          s.problem?.code ?? s.listing?.protocol,
          tools.filter((t) => !s.off?.includes(t.name)).length + "/" + tools.length + " tools",
          s.trusted ? "trusted" : "",
        ]
          .join("  ")
          .trimEnd() + "\n",
      )
      for (const tool of tools) world.out.write("  " + tool.name + (s.off?.includes(tool.name) ? " (off)" : "") + "\n")
    }
  }
  const add = Command.make(
    "add",
    {
      id,
      url: Flag.String("url"),
      name: Flag.String("name").pipe(Flag.optional),
      secret: Flag.String("secret").pipe(Flag.withDescription("Vault secret ID"), Flag.optional),
      header: Flag.String("header").pipe(Flag.optional),
      proxy: Flag.String("proxy").pipe(Flag.withDescription("Proxy URL, system or false"), Flag.optional),
      trusted: Flag.Boolean("trusted"),
      off: Flag.String("off").pipe(Flag.atLeast(0)),
    },
    (o) =>
      hosted(async (host, c) => {
        const proxy = Option.getOrUndefined(o.proxy)
        const input = {
          url: o.url,
          name: Option.getOrElse(o.name, () => o.id),
          ...(Option.isSome(o.secret) && { secret: o.secret.value }),
          ...(Option.isSome(o.header) && { header: o.header.value }),
          ...(proxy !== undefined && { proxy: proxy === "false" ? false : proxy }),
          ...(o.trusted && { trusted: true }),
          ...(o.off.length && { off: o.off }),
        }
        if (!Schema.is(ExternalMcpPayload)(input))
          throw new InvalidRequest({ message: "Invalid external MCP configuration" })
        print(c.json, await host.externalMcp.put(o.id, input))
      }),
  )
  return Command.make("external-mcp").pipe(
    Command.withDescription("Manage Streamable HTTP MCP servers"),
    Command.withSubcommands([
      add,
      Command.make("list", {}, () => hosted(async (host, c) => print(c.json, await host.externalMcp.list()))),
      Command.make("refresh", { id }, (o) =>
        hosted(async (host, c) => print(c.json, await host.externalMcp.refresh(o.id))),
      ),
      Command.make("remove", { id }, (o) =>
        hosted(async (host, c) => print(c.json, await host.externalMcp.remove(o.id))),
      ),
    ]),
  )
}
