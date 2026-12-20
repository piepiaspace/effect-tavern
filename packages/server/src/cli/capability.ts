// `tavern capability <name>`: one catalog operation alone (runtime catalog/registry.ts) on the tavern the command
// reaches (src/reach.ts), the same as `POST /capabilities/<name>`: its JSON input from stdin or `--file`, its JSON output
// on stdout. A door that streams (narrate) prints its prose as it comes, then a line break; `--jsonl` prints each frame
// as a JSON line instead, and `--json` the output alone. `--list` names every door, reaching nothing. `--cadence` says how
// its calls come, for the prompt cache, as the HTTP door's `?cadence=` does.
import { CALL_CADENCES } from "@effect-tavern/provider/src/cache.ts"
import { Json } from "@effect-tavern/runtime/bin/cli.ts"
import { capabilityOf } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse.ts"
import { phases } from "@effect-tavern/runtime/src/session.ts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { Answered, InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

/** What the host's doors open: every operation but those only a conversation bound to an incident has. */
const doors = new Map(opsFor(catalog, { surface: "http" }).map((op) => [op.name, op]))
/** The --list name column: the longest name and two spaces. */
const width = Math.max(...[...doors.keys()].map((n) => n.length)) + 2
/** An operation's description up to its first sentence's end, for one line of --list. */
const gist = (description: string) => /^.*?[.。](?=\s|$)/.exec(description)?.[0] ?? description

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

/** A streaming door's frame as it reaches the command (serve-capabilities.ts `Frame`). */
type Frame =
  | { kind: "delta"; part: { type: string; text: string } }
  | { kind: "output"; output: unknown }
  | { kind: "error"; code: string; message: string }

export const capabilityCommand = <R>(world: World, hosted: Hosted<R>, at: (file: string) => string) => {
  const out = (s: string) => world.out.write(s)
  return Command.make(
    "capability",
    {
      name: Argument.String("name").pipe(
        Argument.withDescription("the operation, as --list names it (world.act, polish, docs.search, ...)"),
        Argument.optional,
      ),
      list: Flag.Boolean("list").pipe(Flag.withDefault(false), Flag.withDescription("name every capability and stop")),
      file: Flag.String("file").pipe(
        Flag.withAlias("f"),
        Flag.withDescription("read the JSON input from this file instead of stdin"),
        Flag.optional,
      ),
      jsonl: Flag.Boolean("jsonl").pipe(
        Flag.withDefault(false),
        Flag.withDescription("a streaming capability's frames, one JSON line each"),
      ),
      route: Flag.Literals("route", phases).pipe(
        Flag.withDescription("run every call on this stage's route instead of each call's own"),
        Flag.optional,
      ),
      provider: Flag.String("provider").pipe(
        Flag.withDescription("run every call on this provider's --model (both from the tavern's settings)"),
        Flag.optional,
      ),
      model: Flag.String("model").pipe(Flag.withDescription("a model the --provider lists"), Flag.optional),
      cadence: Flag.Literals("cadence", CALL_CADENCES).pipe(
        Flag.withDescription(
          "how the calls come, for the prompt cache: oneshot (alone, the default), burst (a short loop), session (an app's conversation)",
        ),
        Flag.optional,
      ),
    },
    ({ name, list, file, jsonl, route, provider, model, cadence }) =>
      Effect.gen(function* () {
        const json = yield* Json
        if (list || Option.isNone(name)) {
          if (!list) return yield* new InvalidRequest({ message: "name a capability, or --list" })
          out(
            json
              ? `${JSON.stringify([...doors.values()].map((op) => ({ name: op.name, capability: capabilityOf(op.name), title: op.title, description: op.description, streams: op.streams === true })))}\n`
              : [...doors.values()].map((op) => `${op.name.padEnd(width)}${gist(op.description)}\n`).join(""),
          )
          return
        }
        const door = name.value
        const op = doors.get(door)
        if (!op)
          return yield* new InvalidRequest({ message: `no capability ${door}: tavern capability --list names them` })
        yield* hosted(async (host) => {
          const input = Option.isSome(file) ? await Bun.file(at(file.value)).text() : ((await world.stdin?.()) ?? "")
          if (!input.trim()) throw new InvalidRequest({ message: `${door}: no input (stdin or --file)` })
          const query = {
            ...(Option.isSome(route) && { route: route.value }),
            ...(Option.isSome(provider) && { provider: provider.value }),
            ...(Option.isSome(model) && { model: model.value }),
            ...(Option.isSome(cadence) && { cadence: cadence.value }),
          }
          const response = await host.capability(door, input, query)
          if (!op.streams) {
            out(`${JSON.stringify(await response.json())}\n`)
            return
          }
          let failed: Frame | undefined
          await readTurnEvents<Frame>(response.body!, (frame) => {
            if (frame.kind === "error") failed = frame
            else if (jsonl) out(`${JSON.stringify(frame)}\n`)
            else if (frame.kind === "output") out(json ? `${JSON.stringify(frame.output)}\n` : "\n")
            else if (!json && frame.part.type === "text-delta") out(frame.part.text)
          })
          if (failed?.kind === "error")
            throw new Answered({ status: response.status, message: failed.message, code: failed.code })
        })
      }),
  ).pipe(
    Command.withDescription(
      "Run one capability alone on the tavern's models: JSON in (stdin or --file), JSON out; --list names them",
    ),
  )
}
