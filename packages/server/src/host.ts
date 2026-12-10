// Shared standalone environment for the HTTP host and in-process CLI. No developer credentials, and no cards: the
// shelf is what the library's store holds. The settings are the caller's, read once by cli/config.ts.
import { fake } from "@effect-tavern/provider/src/fake.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import { mkdirSync } from "node:fs"
import { libraryFile } from "./announce.ts"
import type { Config } from "./cli/config.ts"
import { open } from "./data.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import { tavern } from "./tavern.ts"

export const openHost = async (
  { data: dir, fake: scripted, page }: Pick<Config, "data" | "fake"> & { page?: boolean },
  logbook?: Logbook, // the running server's (start.ts); a command's library keeps a silent one
) => {
  mkdirSync(dir, { recursive: true })
  const preparePure = import.meta.url.includes("$bunfs")
    ? (await (await import("./sandbox-host.ts")).prepareBunSandbox()).preparePure
    : (await import("@effect-tavern/runtime/support/sandbox.ts")).bunPreparePure
  return standalone(open(libraryFile(dir)), { scripted, page, preparePure }, logbook)
}

/** The standalone tavern over a library already open: `openHost`'s, and the app's (packages/app), whose host holds the file. */
export const standalone = (
  data: ReturnType<typeof open>,
  {
    scripted,
    page,
    preparePure,
  }: { scripted?: boolean; page?: boolean; preparePure?: (source: string) => PureInvoker },
  logbook = openLogbook({ level: "quiet" }),
) => {
  const model = scripted ? fake((call) => defaultAnswer(readStage(call), { notes: "", options: [] })) : undefined
  return tavern({
    data,
    scripted,
    page,
    ...(preparePure && { preparePure }),
    ...(model && { model: () => model, pinned: true }),
    logbook,
  })
}
