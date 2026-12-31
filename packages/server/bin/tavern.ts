#!/usr/bin/env bun
import {
  ModelId,
  PackId,
  ProviderId,
  StoryId,
  StoredHatId,
  StoredPackId,
  StoredPersonaId,
} from "@effect-tavern/runtime/src/ids.ts"
import {
  PALETTE_TAGS,
  normalizeNarratorChoice,
  type PaletteTag,
  type ProductRunMode,
  type StoryChoices,
  type StoryChoicesDraft,
} from "@effect-tavern/runtime/src/layer.ts"
import { USER_NAME } from "@effect-tavern/runtime/src/names.ts"
import type { StandingPlan } from "@effect-tavern/runtime/src/plan.ts"
// The `tavern` command: one tree, the compiled binary's entry (package.json `compile`) and `bun run tavern` from
// source. `tavern` shows help and `tavern start` serves. Settings come from cli/config.ts alone; a command
// reaches its library by itself (src/reach.ts): the tavern at --server, else the running tavern that announced itself on
// the data directory, else the library opened here. `run(argv, world)` is the whole of it, for tests.
//
// The player's commands are a tavern's life: `tavern start` holds the wake lock and opens the page on a
// terminal, `stop`, `status`, `update`, `doctor` (src/cli/); `inspect` reads a file someone sent. Every failure a person
// reads is worded by the terminal's tables (src/term/: `explain`, then `failure`), or is one
// `{"error":{code,message,next}}` line under --json.
//
// Exit codes: 0 done; 1 refused or failed; 2 the command line was wrong (and `update` with nobody to ask and no
// --yes, and an `inspect` that has to be told which conversation); 3 the library cannot be reached (and `status` when no
// tavern runs).
import { BunServices } from "@effect/platform-bun"
import { authorCommands, CardSource } from "@effect-tavern/runtime/bin/card.ts"
import { Here, Json } from "@effect-tavern/runtime/bin/cli.ts"
import { packCheckCommand } from "@effect-tavern/runtime/bin/pack.ts"
import { unrollCommand } from "@effect-tavern/runtime/bin/unroll.ts"
import { checkSource, parseCard, unreadable } from "@effect-tavern/runtime/support/author.ts"
import { packCardZip } from "@effect-tavern/runtime/src/bundle.ts"
import {
  checkPack,
  packIdFromFilename,
  parsePack,
  printPack,
  resolveScenarioPack,
} from "@effect-tavern/runtime/support/pack.ts"
import { runScenario } from "@effect-tavern/runtime/support/scenario.ts"
import { decodeCard, type Card } from "@effect-tavern/runtime/src/card.ts"
import {
  APP_DEFAULT_RECENT_TOKENS,
  budgetRevision,
  type WindowBudget,
  type WindowSetting,
  type WindowView,
} from "@effect-tavern/runtime/src/budget.ts"
import { Cause, Console, Effect, Exit, Option, Schema } from "effect"
import { Argument, CliConfig, CliError, CliOutput, Command, Flag, GlobalFlag } from "effect/cli"
import { existsSync, unlinkSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { format } from "node:util"
import {
  bundleRoot,
  compiled,
  config,
  processWorld,
  version,
  type Config,
  type Flags,
  type World,
} from "../src/cli/config.ts"
import { noDevice } from "../src/cli/device.ts"
import { doctor } from "../src/cli/doctor.ts"
import { Failed } from "../src/cli/failed.ts"
import { already, showStatus, stop } from "../src/cli/lifecycle.ts"
import { agentCommand } from "../src/cli/agents.ts"
import { externalMcpCommand } from "../src/cli/external-mcp.ts"
import { capabilityCommand } from "../src/cli/capability.ts"
import { inspectCommand } from "../src/cli/inspect.ts"
import { draftsCommand, receiptsCommand } from "../src/cli/receipts.ts"
import { openHost } from "../src/host.ts"
import { mcpOf } from "../src/outside-door.ts"
import { mcpStdio } from "../src/mcp/stdio.ts"
import { chatCommand } from "../src/cli/chat.ts"
import { fail, screenOf } from "../src/cli/say.ts"
import { update } from "../src/cli/update.ts"
import type { CliHost } from "../src/cli-host.ts"
import { InvalidRequest } from "../src/errors.ts"
import { doCommand, play } from "../src/play.ts"
import { reachEffect } from "../src/reach.ts"
import { sourceForPath } from "../src/read-source-dir.ts"
import { startEffect, told } from "../src/start.ts"

export type ExitCode = 0 | 1 | 2 | 3

// Anywhere on the command line, before or after the command: --data, --server, --json, -h/--help, -V/--version.
const Data = GlobalFlag.Setting("data")({
  flag: Flag.String("data").pipe(
    Flag.withDescription(`the library's directory (TAVERN_DATA; default ${compiled ? "~" : "."}/.tavern)`),
    Flag.optional,
  ),
})
const Server = GlobalFlag.Setting("server")({
  flag: Flag.String("server").pipe(
    Flag.withDescription(
      "talk to the tavern at this address, on another machine say (TAVERN_SERVER); one running on this machine is found by itself",
    ),
    Flag.optional,
  ),
})
const Version = GlobalFlag.Action({
  flag: Flag.Boolean("version").pipe(
    Flag.withAlias("V"),
    Flag.withDescription("Show the version"),
    Flag.withDefault(false),
  ),
  run: (_, { version }) => Console.log(`tavern ${version}`),
})
// effect/cli's --wizard, --completions and --log-level are left out: the built-ins are help and version only.
/** Card mechanics compared after compile when deciding whether to replay its scenario. */
const mechanics = (c: Card) => JSON.stringify([c.state, c.logic, c.over])
const builtIns = CliConfig.layer({ builtIns: [GlobalFlag.Help, Version] })

/** The client build: an asset at the compiled binary's root, packages/client/dist from source. */
const dist = resolve(bundleRoot(import.meta.path) ?? import.meta.dirname, compiled ? "dist" : "../../client/dist")

/** Clean non-zero exit without printing a failure message: `status` with no tavern, `doctor` with a ✗. */
class ExitWith extends Schema.TaggedError<ExitWith>()("tavern/ExitWith", {
  code: Schema.Literals([0, 1, 2, 3]),
}) {}

const tree = (world: World) => {
  const out = (s: string) => world.out.write(`${s}\n`)
  const note = (s: string) => world.err.write(`${s}\n`)
  const at = (file: string) => resolve(world.cwd, file)
  /** This run's settings: the global flags, what a command adds, and the environment. */
  const configured = (more: Flags) =>
    Effect.flatMap(Effect.all({ data: Data, server: Server, json: Json }), (g) =>
      Effect.try({
        try: () =>
          config(
            { data: Option.getOrUndefined(g.data), server: Option.getOrUndefined(g.server), json: g.json, ...more },
            world,
          ),
        catch: (e) => e,
      }),
    )
  const task = (f: (c: Config) => Promise<void>, more: Flags = {}) =>
    Effect.flatMap(configured(more), (c) => Effect.tryPromise({ try: () => f(c), catch: (e) => e }))
  const taskExit = (f: (c: Config) => Promise<ExitCode>, more: Flags = {}) =>
    Effect.flatMap(configured(more), (c) =>
      Effect.flatMap(Effect.tryPromise({ try: () => f(c), catch: (e) => e }), (code) =>
        code === 0 ? Effect.void : Effect.fail(new ExitWith({ code })),
      ),
    )
  const hosted = (f: (host: CliHost, c: Config) => Promise<void>, more?: Flags) =>
    Effect.scoped(
      Effect.gen(function* () {
        const c = yield* configured(more ?? {})
        const reached = yield* Effect.acquireRelease(reachEffect(c), ({ host }) =>
          Effect.promise(() => Promise.resolve(host.close())),
        )
        if (reached.found)
          note(c.lang === "en" ? `through the tavern running at ${reached.at}` : `经由正在运行的酒馆 ${reached.at}`)
        yield* Effect.tryPromise({ try: () => f(reached.host, c), catch: (e) => e })
      }),
    )
  const startFlags = {
    port: Flag.Int("port").pipe(
      Flag.withAlias("p"),
      Flag.withDescription("TCP port to listen on (TAVERN_PORT; default 7777)"),
      Flag.optional,
    ),
    bind: Flag.String("bind").pipe(
      Flag.withDescription("address to listen on (TAVERN_BIND; default 127.0.0.1)"),
      Flag.optional,
    ),
    headless: Flag.Boolean("headless").pipe(
      Flag.withDefault(false),
      Flag.withDescription("serve the HTTP+SSE API only, without the page"),
    ),
    log: Flag.Literals("log", ["full", "turn", "quiet"]).pipe(
      Flag.withDescription(
        "what the terminal shows: full (requests and replies, the default), turn (one line a turn) or quiet (failures only; TAVERN_LOG)",
      ),
      Flag.optional,
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDefault(true),
      Flag.withDescription("open the page in a browser (default: true; pass --no-open to skip)"),
    ),
  }
  const install = Command.make(
    "install",
    {
      file: Argument.String("file").pipe(
        Argument.withDescription(
          "a card folder, a .yaml card file (with its files beside it), a .zip, or one card's https link",
        ),
      ),
    },
    ({ file }) =>
      hosted(async (host, c) => {
        const installed = (card: { id: string }) =>
          out(c.json ? JSON.stringify({ id: card.id, installed: true }) : `Installed ${card.id}`)
        if (/^https:\/\//i.test(file)) return installed(await host.link(file))
        const path = at(file)
        await stat(path) // nothing there is `no-file`, before anything is read
        // checked here as the shelf's gate would check it, the card's own files with it: refused with its own lines,
        // and the shelf left as it was
        const opened = await sourceForPath(path).then(
          (source) => ({ source }),
          (cause: unknown) => ({ cause }),
        )
        const { report, text, assets } =
          "source" in opened
            ? await checkSource(opened.source, file)
            : { report: unreadable(file, opened.cause), text: undefined, assets: [] }
        const errors = report.diagnostics.filter((d) => d.level === "error")
        for (const d of report.diagnostics.filter((d) => d.level !== "error"))
          note(`${d.level} ${d.path}: ${d.message}${d.hint ? `\n  hint: ${d.hint}` : ""}`)
        if (errors.length || text === undefined) {
          const id = (() => {
            try {
              const v = parseCard(text ?? "") as { id?: unknown } | null
              return typeof v?.id === "string" ? v.id : undefined
            } catch {
              return undefined
            }
          })()
          throw new Failed({
            code: "card-invalid",
            message: errors.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n"),
            file,
            ...(id && { card: id }),
          })
        }
        // In-process CLI reads the local source directly (no repacking, no 512 MiB HTTP ceiling); over a network or
        // running dev server, pack a STORE .zip in memory so the host never reads local paths.
        if (host.installSource && "source" in opened) {
          installed(await host.installSource(opened.source))
          return
        }
        const body =
          "source" in opened && opened.source.kind === "zip"
            ? new Uint8Array(await readFile(path))
            : assets.length
              ? packCardZip({ cardText: text, assets })
              : text
        installed(await host.install(body))
      }),
  ).pipe(
    Command.withDescription(
      "Validate and install a card onto the shelf, over the card of that id: from its folder, its file, a .zip, or its https link",
    ),
  )
  const cardId = Argument.String("id").pipe(Argument.withDescription("installed card id"))
  const origin = (o: { via: string; depot?: string; version?: string; edited?: boolean }) =>
    [o.via === "depot" ? o.depot : o.via, o.version, o.edited ? "edited" : ""].filter(Boolean).join(" ")
  const cardList = Command.make("list", {}, () =>
    hosted(async (host, c) => {
      const rows = await host.cards()
      out(c.json ? JSON.stringify(rows) : rows.map((r) => `${r.id}\t${r.title}\t${origin(r.origin)}`).join("\n"))
    }),
  ).pipe(Command.withDescription("List the installed cards and how each reached the install"))
  const cardRemove = Command.make("remove", { id: cardId }, ({ id }) =>
    hosted(async (host, c) => {
      await host.remove(id)
      out(c.json ? JSON.stringify({ id, removed: true }) : `Removed ${id}`)
    }),
  ).pipe(Command.withDescription("Remove an installed card and its stories"))
  const output = Flag.String("output").pipe(
    Flag.withAlias("o"),
    Flag.withDescription("write candidate YAML to file instead of stdout"),
    Flag.optional,
  )
  const load = async (file: string) => decodeCard(Bun.YAML.parse(await Bun.file(at(file)).text()))
  const save = async (card: unknown, output: Option.Option<string>) => {
    const yaml = Bun.YAML.stringify(card)
    if (Option.isSome(output)) await Bun.write(at(output.value), yaml)
    else out(yaml)
  }
  const cardExport = Command.make(
    "export",
    {
      id: cardId,
      output: Flag.String("output").pipe(
        Flag.withAlias("o"),
        Flag.withDescription("write to this file instead of stdout; a card with files of its own is always a .zip"),
        Flag.optional,
      ),
    },
    ({ id, output }) =>
      hosted(async (host, c) => {
        const got = await host.exportCard(id)
        if ("text" in got) {
          if (Option.isSome(output)) await Bun.write(at(output.value), got.text)
          else out(got.text)
          return
        }
        // a .zip is never written to the terminal, and never under a name that says it is something else
        const name = Option.match(output, {
          onNone: () => `${id}.zip`,
          onSome: (o) => (/\.zip$/i.test(o) ? o : `${o.replace(/\.ya?ml$/i, "")}.zip`),
        })
        await Bun.write(at(name), got.zip)
        out(c.json ? JSON.stringify({ id, output: name, bytes: got.zip.byteLength }) : `Wrote ${name}`)
      }),
  ).pipe(
    Command.withDescription(
      "Export an installed card: its YAML card file, or a .zip of the card and its files when it carries any",
    ),
  )
  const compile = Command.make(
    "compile",
    {
      file: Argument.String("file").pipe(Argument.withDescription("path to a .yaml card file")),
      output,
      select: Flag.String("select").pipe(
        Flag.atLeast(1),
        Flag.withDescription("card path(s) selected as context (e.g. fiction.setting, lore.letter.layers[1])"),
      ),
      intent: Flag.String("intent").pipe(Flag.withDescription("natural-language mechanism intent to compile")),
    },
    ({ file, output, select, intent }) =>
      hosted(async (host) => {
        const card = await load(file)
        const result = await host.author.compile({ card, select, intent })
        const scenario = at(file).replace(/\.ya?ml$/, "") + ".scenario.yaml"
        if (existsSync(scenario) && mechanics(card) !== mechanics(result.candidate)) {
          try {
            const parsedScenario = Bun.YAML.parse(await Bun.file(scenario).text())
            const scenarioPack = await resolveScenarioPack(parsedScenario, scenario)
            const steps = await runScenario(
              result.candidate,
              parsedScenario,
              scenarioPack ? { pack: scenarioPack } : undefined,
            )
            note(`scenario: PASS ${steps.length} step(s)`)
          } catch (e) {
            note(`scenario: FAIL ${String(e)}`)
          }
        }
        for (const d of result.diagnostics) note(`${d.level} ${d.rule} ${d.path}: ${d.message}`)
        await save(result.candidate, output)
      }),
  ).pipe(
    Command.withDescription(
      "Compile state, ending, theater wiring and bindings from selected card prose and intent; leaves theater text empty",
    ),
  )
  const sort = Command.make(
    "sort",
    {
      file: Argument.String("file").pipe(Argument.withDescription("path to target .yaml card file")),
      source: Argument.String("source").pipe(
        Argument.withDescription("source markdown or notes file to place verbatim"),
      ),
      output,
    },
    ({ file, source, output }) =>
      hosted(async (host) => {
        const result = await host.author.sort({ card: await load(file), source: await Bun.file(at(source)).text() })
        await save(result.candidate, output)
      }),
  ).pipe(Command.withDescription("Place whole paragraphs from a source document into card slots verbatim"))
  const review = Command.make(
    "review",
    { file: Argument.String("file").pipe(Argument.withDescription("path to a .yaml card file")) },
    ({ file }) =>
      hosted(async (host, c) => {
        const { diagnostics } = await host.author.review({ card: await load(file) })
        if (c.json) out(JSON.stringify(diagnostics))
        else for (const d of diagnostics) note(`${d.level} ${d.rule} ${d.path}: ${d.message}`)
      }),
  ).pipe(Command.withDescription("Run read-only semantic consistency review and emit path-addressed warnings"))
  const card = Command.make("card").pipe(
    Command.withDescription("Cards: a file offline, the shelf, the author model"),
    Command.withSubcommands([
      ...authorCommands,
      unrollCommand,
      install,
      cardList,
      cardExport,
      cardRemove,
      compile,
      sort,
      review,
    ]),
  )

  const packId = Argument.String("id").pipe(Argument.withDescription("installed writing pack id"))
  const packOutput = Flag.String("output").pipe(
    Flag.withAlias("o"),
    Flag.withDescription("write pack JSON (or YAML for .yaml/.yml) to file instead of stdout"),
    Flag.optional,
  )
  const packList = Command.make("list", {}, () =>
    hosted(async (host, c) => {
      const rows = await host.packs.list()
      out(
        c.json
          ? JSON.stringify(rows)
          : rows
              .map((r) => `${r.id}\t${r.name}${r.default ? "\t(default)" : ""}\t${r.entries?.length ?? 0} entries`)
              .join("\n"),
      )
    }),
  ).pipe(Command.withDescription("List the writing packs installed in the library"))
  const packInstall = Command.make(
    "install",
    {
      file: Argument.String("file").pipe(Argument.withDescription("path to a .pack.json or .yaml writing pack file")),
      id: Flag.String("id").pipe(Flag.withDescription("override the pack id when installing"), Flag.optional),
      default: Flag.Boolean("default").pipe(
        Flag.withDefault(false),
        Flag.withDescription("mark this writing pack as the library's default"),
      ),
    },
    ({ file, id: explicitId, default: asDefault }) =>
      hosted(async (host, c) => {
        const source = await Bun.file(at(file)).text()
        const fallbackId = Option.isSome(explicitId) ? explicitId.value : packIdFromFilename(file)
        const parsed = (() => {
          try {
            const v = parsePack(source)
            return v && typeof v === "object" && !Array.isArray(v)
              ? Option.isSome(explicitId)
                ? { ...(v as Record<string, unknown>), id: explicitId.value }
                : v
              : v
          } catch {
            return undefined
          }
        })()
        const report =
          parsed === undefined ? checkPack(source, { fallbackId }) : checkPack(JSON.stringify(parsed), { fallbackId })
        const errors = report.diagnostics.filter((d) => d.level === "error")
        for (const d of report.diagnostics.filter((d) => d.level !== "error"))
          note(`${d.level} ${d.rule} ${d.path}: ${d.message}${d.hint ? `\n  hint: ${d.hint}` : ""}`)
        if (errors.length) {
          throw new Failed({
            code: "pack-invalid",
            message: errors.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n"),
            file,
          })
        }
        const raw = parsed as Record<string, unknown>
        const targetId = report.id ?? fallbackId
        const { id: _ignored, default: _ignoredDefault, ...rest } = raw
        await host.packs.put(targetId, {
          ...(rest as Omit<Parameters<CliHost["packs"]["put"]>[1], "default">),
          ...(asDefault ? { default: true } : {}),
        })
        out(
          c.json
            ? JSON.stringify({ id: targetId, installed: true, ...(asDefault ? { default: true } : {}) })
            : `Installed ${targetId}${asDefault ? " (default)" : ""}`,
        )
      }),
  ).pipe(Command.withDescription("Validate and install a writing pack from JSON or YAML"))
  const packExport = Command.make("export", { id: packId, output: packOutput }, ({ id, output }) =>
    hosted(async (host) => {
      const rows = await host.packs.list()
      const found = rows.find((r) => r.id === id)
      if (!found) throw new Failed({ code: "not-found", message: `no writing pack ${id}` })
      const { default: _mark, ...clean } = found
      const fmt = Option.isSome(output) && /\.ya?ml$/i.test(output.value) ? "yaml" : "json"
      const text = printPack(clean, fmt)
      if (Option.isSome(output)) await Bun.write(at(output.value), text)
      else out(text.trimEnd())
    }),
  ).pipe(Command.withDescription("Export an installed writing pack as JSON (or YAML with -o *.yaml)"))
  const packRemove = Command.make("remove", { id: packId }, ({ id }) =>
    hosted(async (host, c) => {
      await host.packs.remove(id)
      out(c.json ? JSON.stringify({ id, removed: true }) : `Removed ${id}`)
    }),
  ).pipe(Command.withDescription("Remove an installed writing pack"))
  const pack = Command.make("pack").pipe(
    Command.withDescription("Writing packs: check offline, list, install, export, remove"),
    Command.withSubcommands([packCheckCommand, packList, packInstall, packExport, packRemove]),
  )

  const depotId = Argument.String("library").pipe(Argument.withDescription("card library id (see depot list)"))
  const depot = Command.make("depot").pipe(
    Command.withDescription("Card libraries: add, list, browse, take a card from one, forget"),
    Command.withSubcommands([
      Command.make(
        "add",
        {
          location: Argument.String("location").pipe(
            Argument.withDescription(
              "an https URL of a library (its index.json or the directory above it), or a local directory",
            ),
          ),
        },
        ({ location }) =>
          hosted(async (host, c) => {
            const d = await host.depots.add(/^https?:\/\//i.test(location) ? location : at(location))
            out(c.json ? JSON.stringify(d) : `Added ${d.id}\t${d.name}`)
          }),
      ).pipe(Command.withDescription("Add a card library; a directory only without --server")),
      Command.make("list", {}, () =>
        hosted(async (host, c) => {
          const rows = await host.depots.list()
          out(c.json ? JSON.stringify(rows) : rows.map((d) => `${d.id}\t${d.name}\t${d.location}`).join("\n"))
        }),
      ).pipe(Command.withDescription("List the card libraries the install knows")),
      Command.make("show", { id: depotId }, ({ id }) =>
        hosted(async (host, c) => {
          const d = await host.depots.view(id)
          out(
            c.json
              ? JSON.stringify(d)
              : d.entries
                  .map((e) => `${e.id}\t${e.title}\t${e.version ?? ""}\t${e.state}${e.edited ? " edited" : ""}`)
                  .join("\n"),
          )
        }),
      ).pipe(Command.withDescription("Read a card library's index: its cards, each against the shelf")),
      Command.make(
        "pull",
        {
          id: depotId,
          entry: Argument.String("card").pipe(Argument.withDescription("card id in the library")),
          replace: Flag.Boolean("replace").pipe(
            Flag.withDefault(false),
            Flag.withDescription("take it over a card of that id already installed (an update)"),
          ),
        },
        ({ id, entry, replace }) =>
          hosted(async (host, c) => {
            const card = await host.depots.pull(id, entry, replace)
            out(c.json ? JSON.stringify({ id: card.id, installed: true }) : `Installed ${card.id}`)
          }),
      ).pipe(Command.withDescription("Copy one card of a library onto the shelf")),
      Command.make("remove", { id: depotId }, ({ id }) =>
        hosted(async (host, c) => {
          await host.depots.remove(id)
          out(c.json ? JSON.stringify({ id, removed: true }) : `Removed ${id}`)
        }),
      ).pipe(Command.withDescription("Forget a card library; the cards taken from it stay")),
    ]),
  )

  const storyId = Argument.Int("id").pipe(Argument.withDescription("numeric story id"))
  /** A ceiling as typed: tokens, `none` (no ceiling of the player's), or `default` (the app's: undefined). */
  const ceilingOf = (s: string): Option.Option<WindowSetting | undefined> =>
    s === "default"
      ? Option.some(undefined)
      : s === "none"
        ? Option.some({ ceiling: null })
        : /^[1-9]\d*$/.test(s)
          ? Option.some({ ceiling: Number(s) })
          : Option.none()
  /** The resolved budget: the ceiling on the recent transcript, and whose it is. */
  const budgetLines = (b: WindowBudget) => [`ceiling\t${b.ceiling ?? "none"} (${b.from})`]
  /** A story's window at its head: the budget, where the cut fell and how many turns before it go unsent. */
  const windowLines = ({ budget, cut }: WindowView) => [
    ...budgetLines(budget),
    `window\t${cut.tokens}${cut.cutAfter === undefined ? "" : `, after #${cut.cutAfter}`}${cut.outside ? `, ${cut.outside} earlier turns not sent` : ""}`,
  ]
  const story = Command.make("story").pipe(
    Command.withDescription("Stories: create, list, read, do, export, pack, window, remove"),
    Command.withSubcommands([
      Command.make(
        "new",
        { card: Argument.String("card").pipe(Argument.withDescription("installed card id")) },
        ({ card }) =>
          hosted(async (host, c) => {
            const id = await host.create(card)
            out(c.json ? JSON.stringify({ id }) : String(id))
          }),
      ).pipe(Command.withDescription("Create an empty story for a card and print its id")),
      Command.make("list", {}, () =>
        hosted(async (host, c) => {
          const rows = await host.list()
          out(
            c.json
              ? JSON.stringify(rows)
              : rows.map((r) => `${r.id}\t${r.card}\t${r.title ?? ""}\t${r.turns} turns`).join("\n"),
          )
        }),
      ).pipe(Command.withDescription("List all stories in the library")),
      Command.make("show", { id: storyId }, ({ id }) =>
        hosted(async (host, c) => {
          const timeline = await host.timeline(StoryId.make(id))
          out(
            c.json
              ? JSON.stringify(timeline)
              : [
                  `Story ${id}, head ${timeline.head ?? "root"}, revision ${timeline.revision}`,
                  ...timeline.nodes.map(
                    (n) => `#${n.id} <- ${n.parent ?? "root"} [${n.proseStatus}${n.over ? ", over" : ""}]\n${n.prose}`,
                  ),
                ].join("\n\n"),
          )
        }),
      ).pipe(Command.withDescription("Print a story's timeline and prose (or full timeline snapshot with --json)")),
      Command.make(
        "do",
        {
          id: storyId,
          command: Argument.String("command").pipe(
            Argument.withDescription(
              'one command as JSON, the body of POST / and of a view\'s tavern.perform ({"kind":"act","action":{"type":"rest"}}; a node left out is the head; "expectedRevision" refuses it once the story has moved on); - reads it from stdin',
            ),
          ),
        },
        ({ id, command }) =>
          hosted(async (host, c) => {
            const raw = command === "-" ? ((await world.stdin?.()) ?? "") : command
            await doCommand(host, StoryId.make(id), raw, c.json, world)
          }),
      ).pipe(
        Command.withDescription(
          "Run one of the story's commands (advance, act, setField, greet, swipe, reword, edit, checkout, runStage, skipStage, showPolished, setNote, forgetNote); --json streams its events as JSONL",
        ),
      ),
      Command.make(
        "export",
        {
          id: storyId,
          format: Flag.Literals("format", ["md", "json"]).pipe(
            Flag.withDescription("output format: md (default) or json"),
            Flag.optional,
          ),
        },
        ({ id, format }) =>
          hosted(async (host, c) => {
            if (c.json && Option.contains(format, "md")) throw new Error("--json conflicts with --format md")
            out(await host.export(StoryId.make(id), c.json ? "json" : Option.getOrElse(format, () => "md" as const)))
          }),
      ).pipe(Command.withDescription("Export a story as Markdown or JSON")),
      Command.make(
        "pack",
        {
          id: storyId,
          pack: Argument.String("pack").pipe(
            Argument.withDescription("writing pack id to use (omit to show the story's)"),
            Argument.optional,
          ),
          none: Flag.Boolean("none").pipe(Flag.withDefault(false), Flag.withDescription("use no writing pack")),
        },
        ({ id, pack, none }) =>
          hosted(async (host, c) => {
            if (none && Option.isSome(pack))
              throw new InvalidRequest({ message: "--none conflicts with specifying a pack id" })
            const story = StoryId.make(id)
            const row =
              none || Option.isSome(pack)
                ? await host.setPack(story, Option.isSome(pack) ? PackId.make(pack.value) : null)
                : (await host.list()).find((s) => s.id === story)
            if (!row) throw new Error(`no story ${id}`)
            out(c.json ? JSON.stringify({ id, pack: row.choices.pack }) : `Story ${id}\t${row.choices.pack ?? "none"}`)
          }),
      ).pipe(Command.withDescription("Show a story's writing pack, change it, or use none (--none)")),
      Command.make(
        "choices",
        {
          id: storyId,
          pack: Flag.String("pack").pipe(Flag.withDescription("writing pack id, or none"), Flag.optional),
          persona: Flag.String("persona").pipe(
            Flag.withDescription("persona choice: card, none, or a library persona id"),
            Flag.optional,
          ),
          model: Flag.String("model").pipe(
            Flag.withDescription("narrator model override as provider/model, or host to follow narrator role"),
            Flag.optional,
          ),
          hat: Flag.String("hat").pipe(
            Flag.withDescription("narrator hat override: hat id, none, or host to follow narrator role"),
            Flag.optional,
          ),
          palette: Flag.String("palette").pipe(
            Flag.atLeast(0),
            Flag.withDescription("palette selection as tag=entryId or tag=none (repeatable)"),
          ),
          product: Flag.String("product").pipe(
            Flag.atLeast(0),
            Flag.withDescription("product run mode as from:id=auto|manual|off (repeatable)"),
          ),
          name: Flag.String("name").pipe(
            Flag.atLeast(0),
            Flag.withDescription("custom placeholder binding as key=value, or key= to clear (repeatable)"),
          ),
        },
        ({ id, pack, persona, model, hat, palette, product, name }) =>
          hosted(async (host, c) => {
            const story = StoryId.make(id)
            let view = await host.card(story)
            const patch: {
              pack?: PackId | null
              persona?: StoryChoices["persona"]
              narrator?: StoryChoicesDraft["narrator"]
              palette?: Record<string, string | null>
              products?: Record<string, ProductRunMode>
              names?: Record<string, string>
            } = {}
            let dirty = false
            if (Option.isSome(pack)) {
              dirty = true
              patch.pack = pack.value === "none" ? null : StoredPackId.make(pack.value)
            }
            if (Option.isSome(persona)) {
              dirty = true
              patch.persona =
                persona.value === "card"
                  ? { kind: "card" }
                  : persona.value === "none"
                    ? { kind: "none" }
                    : { kind: "persona", id: StoredPersonaId.make(persona.value) }
            }
            if (Option.isSome(model) || Option.isSome(hat)) {
              dirty = true
              const own = view.choices.narrator ?? {}
              const nextModel = Option.isSome(model)
                ? model.value === "host"
                  ? undefined
                  : (() => {
                      const slash = model.value.indexOf("/")
                      if (slash <= 0 || slash === model.value.length - 1)
                        throw new InvalidRequest({
                          message: `--model expects provider/model or host, got ${model.value}`,
                        })
                      return {
                        provider: ProviderId.make(model.value.slice(0, slash)),
                        model: ModelId.make(model.value.slice(slash + 1)),
                      }
                    })()
                : own.model
              const nextHat = Option.isSome(hat)
                ? hat.value === "host"
                  ? undefined
                  : hat.value === "none"
                    ? null
                    : StoredHatId.make(hat.value)
                : own.hat
              patch.narrator =
                normalizeNarratorChoice({
                  ...(nextModel !== undefined && { model: nextModel }),
                  ...(nextHat !== undefined && { hat: nextHat }),
                }) ?? null
            }
            if (palette.length) {
              dirty = true
              const next: Record<string, string | null> = {}
              for (const raw of palette) {
                const eq = raw.indexOf("=")
                if (eq <= 0) throw new InvalidRequest({ message: `--palette expects tag=entryId|none, got ${raw}` })
                const tag = raw.slice(0, eq)
                if (!(PALETTE_TAGS as readonly string[]).includes(tag))
                  throw new InvalidRequest({ message: `unknown palette tag ${tag}` })
                const val = raw.slice(eq + 1)
                next[tag as PaletteTag] = val === "" || val === "none" ? null : val
              }
              patch.palette = next
            }
            if (product.length) {
              dirty = true
              const next: Record<string, ProductRunMode> = {}
              for (const raw of product) {
                const eq = raw.indexOf("=")
                if (eq <= 0)
                  throw new InvalidRequest({ message: `--product expects from:id=auto|manual|off, got ${raw}` })
                const key = raw.slice(0, eq)
                const mode = raw.slice(eq + 1)
                if (!key.includes(":"))
                  throw new InvalidRequest({ message: `--product key must be from:id, got ${key}` })
                if (mode !== "auto" && mode !== "manual" && mode !== "off")
                  throw new InvalidRequest({ message: `--product mode must be auto, manual, or off, got ${mode}` })
                next[key] = mode
              }
              patch.products = next
            }
            if (name.length) {
              dirty = true
              const next: Record<string, string> = { ...view.choices.names }
              for (const raw of name) {
                const eq = raw.indexOf("=")
                if (eq <= 0)
                  throw new InvalidRequest({ message: `--name expects key=value (or key= to clear), got ${raw}` })
                const key = raw.slice(0, eq).trim()
                if (key === USER_NAME) throw new InvalidRequest({ message: "use --persona instead of --name user=..." })
                const val = raw.slice(eq + 1).trim()
                if (val) next[key] = val
                else delete next[key]
              }
              patch.names = next
            }
            if (dirty) {
              await host.patchStory(story, patch)
              view = await host.card(story)
            }
            if (c.json) {
              out(JSON.stringify({ id, choices: view.choices, ...(view.plan && { plan: view.plan }) }))
              return
            }
            const ch = view.choices
            const personaText = ch.persona.kind === "persona" ? ch.persona.id : ch.persona.kind
            const modelText = ch.narrator?.model ? `${ch.narrator.model.provider}/${ch.narrator.model.model}` : "host"
            const hatText =
              ch.narrator?.hat === undefined ? "host" : ch.narrator.hat === null ? "none" : ch.narrator.hat
            const formatPlan = (plan: StandingPlan) =>
              "conflict" in plan
                ? `conflict: ${JSON.stringify(plan.conflict)}`
                : Object.entries(plan.stages)
                    .map(
                      ([k, v]) =>
                        `${k}=${typeof v === "boolean" ? (v ? "on" : "off") : typeof v === "string" ? v : JSON.stringify(v)}`,
                    )
                    .join(" ")
            const lines = [
              `Story ${id}`,
              `pack\t${ch.pack ?? "none"}`,
              `persona\t${personaText}`,
              `narrator.model\t${modelText}`,
              `narrator.hat\t${hatText}`,
              ...Object.entries(ch.palette).map(([k, v]) => `palette.${k}\t${v ?? "none"}`),
              ...Object.entries(ch.products).map(([k, v]) => `product.${k}\t${v}`),
              ...Object.entries(ch.names).map(([k, v]) => `name.${k}\t${v}`),
              ...(view.plan ? [`plan\t${formatPlan(view.plan)}`] : []),
            ]
            out(lines.join("\n"))
          }),
      ).pipe(
        Command.withDescription("Show or update a story's choices (pack, persona, narrator, palette, products, names)"),
      ),
      Command.make("window", { id: storyId }, ({ id }) =>
        hosted(async (host, c) => {
          // the window a line at the head would read, as the story's view carries it (resolved on the server)
          const { window: view } = await host.card(StoryId.make(id))
          if (!view) throw new Error(`no story ${id}`)
          out(c.json ? JSON.stringify({ id, ...view }) : [`Story ${id}`, ...windowLines(view)].join("\n"))
        }),
      ).pipe(
        Command.withDescription(
          "Show the window a story's next turn stands on: the install's ceiling and where the recent transcript is cut",
        ),
      ),
      Command.make("remove", { id: storyId }, ({ id }) =>
        hosted(async (host, c) => {
          await host.drop(StoryId.make(id))
          out(c.json ? JSON.stringify({ id, removed: true }) : `Removed ${id}`)
        }),
      ).pipe(Command.withDescription("Remove a story and all of its nodes")),
    ]),
  )

  const budgeting = Command.make(
    "budget",
    {
      set: Argument.String("tokens|none|default").pipe(
        Argument.filterMap(ceilingOf, (s) => `${s} is not a token count, none or default`),
        Argument.withDescription(
          `the ceiling on the recent transcript in tokens, none, or default (${APP_DEFAULT_RECENT_TOKENS} tokens)`,
        ),
        Argument.optional,
      ),
    },
    ({ set }) =>
      hosted(async (host, c) => {
        const held = await host.budget()
        const view = Option.isSome(set) ? await host.setBudget(set.value, budgetRevision(held)) : held
        out(c.json ? JSON.stringify(view) : budgetLines(view).join("\n"))
      }),
  ).pipe(
    Command.withDescription(
      "Show the recent transcript budget, or set the player's ceiling on it (tokens|none|default)",
    ),
  )

  const playing = Command.make(
    "play",
    {
      target: Argument.String("card-or-story").pipe(
        Argument.withDescription("numeric story id to resume, or card id to start a new story"),
      ),
      card: Flag.Boolean("card").pipe(
        Flag.withDefault(false),
        Flag.withDescription("treat target as a card id, including numeric ids"),
      ),
      model: Flag.Literals("model", ["fake"]).pipe(
        Flag.withDescription("use the deterministic zero-token fake model for this run (MODEL=fake)"),
        Flag.optional,
      ),
      input: Flag.String("input").pipe(
        Flag.withDescription("run a single line or slash command (/greet, /act, /note, ...) and exit"),
        Flag.optional,
      ),
      jsonl: Flag.Boolean("jsonl").pipe(
        Flag.withDefault(false),
        Flag.withDescription("stream one JSON event per line on stdout"),
      ),
      greeting: Flag.Int("greeting").pipe(
        Flag.withDescription("open the new story on greetings[n] (0-based)"),
        Flag.optional,
      ),
      set: Flag.KeyValuePair("set").pipe(
        Flag.withDescription("field=value on a `start` field when the story opens; repeat the flag for more fields"),
        Flag.optional,
      ),
      note: Flag.String("note").pipe(Flag.withDescription("a note to the narrator for the opening"), Flag.optional),
      user: Flag.String("user").pipe(
        Flag.withDescription("the player character's name on this story ({{user}})"),
        Flag.optional,
      ),
    },
    ({ target, card, input, jsonl, model, greeting, set, note, user }) =>
      hosted(
        async (host) => {
          await play(
            host,
            target,
            {
              input: Option.getOrUndefined(input),
              jsonl,
              card,
              greeting: Option.getOrUndefined(greeting),
              set: Option.getOrUndefined(set),
              note: Option.getOrUndefined(note),
              user: Option.getOrUndefined(user),
            },
            world,
          )
        },
        Option.isSome(model) ? { fake: true } : {},
      ),
  ).pipe(
    Command.withDescription("Play a story interactively, via --input, or from stdin (/help inside for slash commands)"),
  )

  const serving = Command.make("start", startFlags, (f) =>
    Effect.flatMap(
      configured({
        port: Option.getOrUndefined(f.port),
        bind: Option.getOrUndefined(f.bind),
        log: Option.getOrUndefined(f.log),
        open: f.open,
      }),
      (c) =>
        Effect.gen(function* () {
          const device = world.device ?? noDevice
          const opening = c.open && (world.terminal?.err ?? false)
          const running = yield* Effect.tryPromise({
            try: () => already(c, world, { device, opening: opening && !f.headless }),
            catch: (e) => e,
          })
          if (running) return
          yield* startEffect(c, {
            dist: f.headless ? undefined : dist,
            screen: screenOf(world),
            device,
            opening,
            ...(world.signal && { signal: world.signal }),
          })
        }),
    ),
  ).pipe(Command.withDescription("Start the page and its API on this machine"))
  const stopping = Command.make("stop", {}, () => task((c) => stop(c, world))).pipe(
    Command.withDescription("Stop the tavern serving this data directory"),
  )
  const statusing = Command.make("status", {}, () => taskExit((c) => showStatus(c, world))).pipe(
    Command.withDescription("Whether a tavern serves this data directory, its address, the data, the version"),
  )
  const updating = Command.make(
    "update",
    {
      yes: Flag.Boolean("yes").pipe(Flag.withAlias("y"), Flag.withDefault(false), Flag.withDescription("do not ask")),
      check: Flag.Boolean("check").pipe(Flag.withDefault(false), Flag.withDescription("only report")),
    },
    ({ yes, check }) => taskExit((c) => update(c, world, { yes, check })),
  ).pipe(Command.withDescription("Show what the latest release changes, ask, and replace this program with it"))
  const doctoring = Command.make(
    "doctor",
    { verbose: Flag.Boolean("verbose").pipe(Flag.withDefault(false), Flag.withDescription("add the raw facts")) },
    ({ verbose }) => taskExit((c) => doctor(c, world, { verbose })),
  ).pipe(Command.withDescription("Check the device, the command, the data, the network and the last failure"))

  return Command.make("tavern").pipe(
    Command.withDescription("Effect Tavern command-line interface."),
    Command.withSubcommands([
      serving,
      stopping,
      statusing,
      updating,
      doctoring,
      inspectCommand(world, task, at),
      card,
      pack,
      depot,
      story,
      chatCommand(world, hosted),
      Command.make("mcp", {}, () =>
        task(async (c) => {
          if (c.server) throw new InvalidRequest({ message: "Use the running server's /mcp endpoint directly" })
          const { data, lib } = await openHost(c)
          try {
            await mcpStdio(mcpOf(lib, world.self?.version ?? version), Bun.stdin.stream(), (line) =>
              world.out.write(line),
            )
          } finally {
            await Effect.runPromise(
              Effect.ensuring(
                lib.close,
                Effect.sync(() => data.close()),
              ),
            )
          }
        }),
      ).pipe(Command.withDescription("Serve MCP on stdin and stdout over a local library")),
      budgeting,
      playing,
      capabilityCommand(world, hosted, at),
      agentCommand(world, hosted),
      externalMcpCommand(world, hosted),
      receiptsCommand(world, hosted),
      draftsCommand(world, hosted),
    ]),
    Command.withGlobalFlags([Json, Data, Server]),
  )
}

/** The library cannot be reached (exit 3): held by another process, from a newer version, nothing answers at the
 *  tavern's address, its owner never said one, or MODEL=fake met a tavern on a real model. */
const unreachable = (e: unknown) =>
  ["library-held", "library-newer", "library-older", "host-unreachable", "host-silent", "host-not-scripted"].includes(
    String((e as { code?: unknown } | null)?.code),
  )

export const run = async (given: readonly string[], world: World): Promise<ExitCode> => {
  // `tavern help` and `tavern help card` are the same as --help: including nested commands
  const argv = given[0] === "help" ? [...given.slice(1), "--help"] : given
  const lang = world.env["TAVERN_LANG"] === "en" ? "en" : "zh"
  const json = argv.includes("--json")
  const base = CliOutput.defaultFormatter({ colors: false })
  const console_: Console.Console = Object.assign(Object.create(console), {
    log: (...a: unknown[]) => world.out.write(`${format(...a)}\n`),
    info: (...a: unknown[]) => world.out.write(`${format(...a)}\n`),
    error: (...a: unknown[]) => world.err.write(`${format(...a)}\n`),
    warn: (...a: unknown[]) => world.err.write(`${format(...a)}\n`),
  })
  // A wrong command line names what was wrong and where its help is, on stderr; stdout stays for results.
  const presenter = CliOutput.layerPresenter({
    present: (event) =>
      event._tag === "InvalidInvocation"
        ? Effect.sync(() =>
            world.err.write(`${base.formatErrors(event.errors)}\n> ${event.commandPath.join(" ")} --help\n`),
          )
        : CliOutput.defaultPresenter.present(event),
  })
  const exit = await Effect.runPromiseExit(
    Command.runWith(tree(world), { version: world.self?.version ?? version })(argv).pipe(
      Effect.provideService(Console.Console, console_),
      Effect.provideService(Here, world.cwd),
      Effect.provideService(CardSource, sourceForPath),
      Effect.provide(presenter),
      Effect.provide(CliOutput.layer(base)),
      Effect.provide(builtIns),
      Effect.provide(BunServices.layer),
    ),
  )
  if (Exit.isSuccess(exit)) return 0
  const error = Cause.squash(exit.cause)
  if (error instanceof ExitWith) return error.code
  if (CliError.isCliError(error) && error._tag === "ShowHelp") return error.errors.length ? 2 : 0
  if (Cause.hasInterruptsOnly(exit.cause)) return 1
  // a failure to start is already on the terminal in plain words (start.ts, through the server's logbook); anything
  // else is said here, in the same words: what happened, why, the next step, the raw facts
  if (!told.has(error as object)) fail(world, error, { lang, json })
  if (unreachable(error)) return 3
  return ["update-needs-yes", "inspect-usage"].includes(String((error as { code?: unknown } | null)?.code)) ? 2 : 1
}

if (import.meta.main) {
  const world = processWorld()
  // A 0.1.6 self-update replaces only the binary. Retire the forwarder its installer left on PATH.
  if (compiled && world.device?.kind === "termux" && basename(process.execPath) === "tavern") {
    const old = Bun.which("effect-tavern")
    const installed = Bun.which("tavern")
    if (old && installed) {
      const forward = `#!/bin/sh\nexec '${installed.replaceAll("'", "'\\''")}' "$@"\n`
      try {
        if (Bun.file(old).size === Buffer.byteLength(forward) && (await Bun.file(old).text()) === forward)
          unlinkSync(old)
      } catch {
        // A read-only old launcher is reported by tavern doctor.
      }
    }
  }
  const code = await run(Bun.argv.slice(2), world)
  if (code) process.exitCode = code
}
