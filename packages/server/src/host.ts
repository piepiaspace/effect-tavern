// Shared standalone environment for the HTTP host and in-process CLI. No developer credentials, and no cards: the
// shelf is what the library's store holds. The settings are the caller's, read once by cli/config.ts.
import { fake } from "@effect-tavern/provider/src/fake.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import type { RunCodeModeEffect } from "@effect-tavern/runtime/src/sandbox/index.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { LocalDepotProvider } from "./depot.ts"
import type { MediaCas } from "./media-cas.ts"
import { libraryFile } from "./announce.ts"
import type { Config } from "./cli/config.ts"
import { open } from "./data.ts"
import { openLogbook, type Logbook } from "./logbook.ts"
import { prepareBunSandbox } from "./sandbox-host.ts"
import { tavern } from "./tavern.ts"

export const openHost = async (
  { data: dir, fake: scripted, page, mcpToken }: Pick<Config, "data" | "fake" | "mcpToken"> & { page?: boolean },
  logbook?: Logbook, // the running server's (start.ts); a command's library keeps a silent one
) => {
  mkdirSync(dir, { recursive: true })
  const { preparePure, runCodeModeEffect } = await prepareBunSandbox()
  // a file pool and local depot reader beside the library; imported here only, so the app's browser bundle of
  // `standalone` never meets node:fs
  const [{ fsMediaCas }, { fsLocalDepot }] = await Promise.all([
    import("./media-cas-fs.ts"),
    import("./read-source-dir.ts"),
  ])
  const media = fsMediaCas(join(dir, "cas"))
  return standalone(
    open(libraryFile(dir)),
    {
      scripted,
      page,
      ...(mcpToken && { outside: { kind: "token", token: mcpToken } }),
      preparePure,
      runCodeModeEffect,
      media,
      localDepot: fsLocalDepot,
    },
    logbook,
  )
}

/** The standalone tavern over a library already open: `openHost`'s, and the app's (packages/app), whose host holds the file. */
export const standalone = (
  data: ReturnType<typeof open>,
  {
    scripted,
    outside,
    page,
    preparePure,
    runCodeModeEffect,
    media,
    localDepot,
  }: {
    outside?: Parameters<typeof tavern>[0]["outside"]
    media?: MediaCas
    localDepot?: LocalDepotProvider
    scripted?: boolean
    page?: boolean
    preparePure?: (source: string) => PureInvoker
    runCodeModeEffect?: RunCodeModeEffect
  },
  logbook = openLogbook({ level: "quiet" }),
) => {
  const model = scripted ? fake((call) => defaultAnswer(readStage(call), { options: [] })) : undefined
  return tavern({
    data,
    scripted,
    outside,
    page,
    ...(preparePure && { preparePure }),
    ...(runCodeModeEffect && { runCodeModeEffect }),
    ...(media && { media }),
    ...(localDepot && { localDepot }),
    ...(model && { model: () => model, pinned: true }),
    logbook,
  })
}
