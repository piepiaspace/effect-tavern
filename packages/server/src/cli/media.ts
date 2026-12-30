// `tavern story media` and `tavern card media`: the roles that make a turn's pictures and sounds by themselves once it
// lands. None is on until the player says so, for a card (every story of it) or for one story over its card.
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Effect } from "effect"
import { Argument, Command } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

/** The roles as typed, each one that makes media; `none` alone is none of them. */
const rolesOf = async (host: CliHost, typed: readonly string[]): Promise<readonly string[]> => {
  if (typed.length === 1 && typed[0] === "none") return []
  const able = (await host.agents.list()).filter((r) => Object.hasOwn(r.definition.works, "media"))
  for (const id of typed)
    if (!able.some((r) => r.definition.id === id))
      throw new InvalidRequest({
        message: `${id} makes no media: use ${able.map((r) => r.definition.id).join(", ")} or none`,
      })
  return [...new Set(typed)]
}
const said = (roles: readonly string[]) => roles.join(" ") || "none"
const role = (also: string) =>
  Argument.String("role").pipe(
    Argument.withDescription(`roles with media work (tavern agent list), or ${also}; omit to show`),
    Argument.variadic(),
  )

export const mediaCommands = <R>(world: World, hosted: Hosted<R>) => {
  const print = (c: Config, id: string | number, value: object, line: string) =>
    world.out.write(`${c.json ? JSON.stringify({ id, ...value }) : line}\n`)
  const story = Command.make(
    "media",
    { id: Argument.Int("id").pipe(Argument.withDescription("numeric story id")), roles: role("none, or card") },
    ({ id, roles }) =>
      hosted(async (host, c) => {
        const at = StoryId.make(id)
        const follows = roles.length === 1 && roles[0] === "card"
        const row = roles.length
          ? await host.setStoryMedia(at, follows ? null : await rolesOf(host, roles))
          : (await host.list()).find((s) => s.id === at)
        if (!row) throw new Error(`no story ${id}`)
        const { mediaAgents } = await host.card(at)
        const from = row.mediaAgents ? "story" : "card"
        print(c, id, { mediaAgents, from }, `Story ${id}\t${said(mediaAgents)}\t${from}`)
      }),
  ).pipe(
    Command.withDescription(
      "Show or set the roles that make a story's pictures and sounds after each turn. Use card to follow the card again.",
    ),
  )
  const card = Command.make(
    "media",
    { id: Argument.String("card").pipe(Argument.withDescription("installed card id")), roles: role("none") },
    ({ id, roles }) =>
      hosted(async (host, c) => {
        const local = roles.length ? await host.setCardMedia(id, await rolesOf(host, roles)) : await host.local(id)
        const mediaAgents = local.mediaAgents ?? []
        print(c, id, { mediaAgents }, `Card ${id}\t${said(mediaAgents)}`)
      }),
  ).pipe(
    Command.withDescription(
      "Show or set the roles that make pictures and sounds after each turn, in every story of a card that says none itself",
    ),
  )
  return { story, card }
}
