// `tavern card unroll`: a SillyTavern card printed for a person or an agent to read (src/unroll.ts).
import { Console, Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { here, Json } from "./cli.ts"
import { markdown, parseCard, unroll } from "../src/unroll.ts"

export const unrollCommand = Command.make(
  "unroll",
  {
    file: Argument.String("file").pipe(
      Argument.withDescription("a SillyTavern card: PNG with a chara/ccv3 chunk, or V2/V3 JSON"),
    ),
    user: Flag.String("user").pipe(
      Flag.withDescription("expand {{user}} to this name and {{char}} to the card's; both stay as written without it"),
      Flag.withDefault(""),
    ),
  },
  ({ file, user }) =>
    Effect.gen(function* () {
      const json = yield* Json
      const path = yield* here(file)
      const u = yield* Effect.tryPromise({
        try: async () => unroll(parseCard(await Bun.file(path).bytes()), { ...(user && { expandMacros: true, user }) }),
        catch: (e) => (e as Error).message,
      })
      yield* Console.log(json ? JSON.stringify(u, null, 2) : markdown(u))
    }),
).pipe(Command.withDescription("Print a SillyTavern card in ST's assembly order, with its trigger list"))
