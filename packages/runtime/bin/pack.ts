// Offline writing-pack check command (`tavern pack check <file>`), mounted under `tavern pack` in
// packages/server/bin/tavern.ts. Reads files against `Here` (cli.ts) and prints through the tree's Console.
import { Console, Effect, FileSystem } from "effect"
import { Argument, Command } from "effect/cli"
import { here, Json } from "./cli.ts"
import { checkPack, packIdFromFilename } from "../support/pack.ts"

const file = Argument.String("file").pipe(Argument.withDescription("path to a .pack.json or .yaml writing pack file"))

export const packCheckCommand = Command.make("check", { file }, ({ file: name }) =>
  Effect.gen(function* () {
    const json = yield* Json
    const path = yield* here(name)
    const fallbackId = packIdFromFilename(name)
    const report = yield* (yield* FileSystem.FileSystem).readFileString(path).pipe(
      Effect.match({
        onSuccess: (source) => checkPack(source, { fallbackId }),
        onFailure: (error): ReturnType<typeof checkPack> => ({
          diagnostics: [{ rule: "io", level: "error", path: name, message: error.message }],
          holes: [],
          counts: { entries: 0, enabledEntries: 0, theaters: 0, lexicon: 0, snippets: 0, format: 0 },
          tokens: 0,
        }),
      }),
    )
    if (json) yield* Console.log(JSON.stringify(report))
    else {
      yield* Effect.forEach(
        report.diagnostics,
        (d) => Console.log(`${d.level} ${d.rule} ${d.path}: ${d.message}${d.hint ? `\n    hint: ${d.hint}` : ""}`),
        { discard: true },
      )
      const { counts } = report
      const label = [report.id, report.name].filter(Boolean).join(" · ") || name
      yield* Console.log(
        `${label}: ${counts.enabledEntries}/${counts.entries} entries, ${counts.theaters} theaters, ${counts.lexicon} lexicon, ${counts.snippets} snippets, ${counts.format} format (~${report.tokens} standing tokens)`,
      )
    }
    const errors = report.diagnostics.filter((d) => d.level === "error").length
    if (errors) return yield* Effect.fail(`${name}: ${errors} error${errors === 1 ? "" : "s"}`)
  }),
).pipe(
  Command.withDescription(
    "Validate writing pack JSON/YAML, palette rules, entries, products, names and standing tokens",
  ),
)
