// Not a test: runs the commands of bin/ in process for the tests, under `card` as the tavern tree
// (packages/server/bin/tavern.ts) mounts them: exit 0 done, 1 failed, 2 a wrong command line.
import { BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Exit } from "effect"
import { CliError, Command } from "effect/cli"
import { basename, dirname, join } from "node:path"
import { format } from "node:util"
import { CardSource, authorCommands } from "../bin/card.ts"
import { Here, Json } from "../bin/cli.ts"
import { unrollCommand } from "../bin/unroll.ts"
import { BundleError, isZip, zipSource, type ReadSource } from "../src/bundle.ts"
import { bundlePathError } from "../src/media.ts"

const card = Command.make("card").pipe(
  Command.withSubcommands([...authorCommands, unrollCommand]),
  Command.withGlobalFlags([Json]),
)

/** As the tavern tree opens what it is pointed at (server read-source-dir.ts `sourceForPath`), short of a folder: a
 *  .zip, or a card file with the files it names beside it. */
const besideSource = async (path: string): Promise<ReadSource> => {
  const bytes = await Bun.file(path).bytes()
  if (isZip(bytes)) return zipSource(bytes)
  const missing = (p: string) =>
    new BundleError({ reason: "missing-asset", message: `The card folder has no file ${p}`, path: p })
  return {
    kind: "dir",
    readCardText: async () => ({ text: new TextDecoder().decode(bytes), entryPath: basename(path) }),
    readAsset: async (p) => {
      const f = Bun.file(join(dirname(path), p))
      if (bundlePathError(p) || !(await f.exists())) throw missing(p)
      return f.bytes()
    },
  }
}

export const runCard = async (args: string[], cwd = process.cwd()) => {
  let stdout = ""
  let stderr = ""
  const sink: Console.Console = Object.assign(Object.create(console), {
    log: (...a: unknown[]) => void (stdout += `${format(...a)}\n`),
    error: (...a: unknown[]) => void (stderr += `${format(...a)}\n`),
  })
  const exit = await Effect.runPromiseExit(
    Command.runWith(card, { version: "test" })(args).pipe(
      Effect.provideService(Console.Console, sink),
      Effect.provideService(Here, cwd),
      Effect.provideService(CardSource, besideSource),
      Effect.provide(BunServices.layer),
    ),
  )
  if (Exit.isSuccess(exit)) return { exitCode: 0, stdout, stderr }
  const error = Cause.squash(exit.cause)
  if (CliError.isCliError(error) && error._tag === "ShowHelp")
    return { exitCode: error.errors.length ? 2 : 0, stdout, stderr }
  stderr += `${error instanceof Error ? error.message : String(error)}\n`
  return { exitCode: 1, stdout, stderr }
}
