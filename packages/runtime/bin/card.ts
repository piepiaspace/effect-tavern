// Offline authoring commands (`tavern card init|check|view|test`, run by the tree in packages/server/bin/tavern.ts);
// pure preview lives in src/view.ts, view snapshots in src/frontend/project.ts. They read files against `Here` (cli.ts) and print through the tree's Console.
import { basename } from "node:path"
import { Console, Effect, FileSystem, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { here, Json } from "./cli.ts"
import { checkCard, readCard, scaffold, templates } from "../support/author.ts"
import { readPack, resolveScenarioPack } from "../support/pack.ts"
import { runScenario } from "../support/scenario.ts"
import { Hat, hatToolProblem, normalizeHatDelivery } from "../src/fragment.ts"
import { view, viewStages } from "../src/view.ts"
import { renderFrontendDts } from "../src/frontend/dts.ts"
import { formatFrontendPreview, previewFrontendViews } from "../src/frontend/project.ts"
import { startCardDevServer } from "../support/card-dev.ts"
import { plain, starter } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { viewNode } from "../support/view-node.ts"

const card = Argument.String("card").pipe(Argument.withDescription("path to a .yaml card file"))
const load = (name: string) =>
  Effect.flatMap(here(name), (path) =>
    Effect.tryPromise({
      try: () => readCard(path),
      catch: (e) => (e as Error).message,
    }),
  )
const loadPack = (name: string) =>
  Effect.flatMap(here(name), (path) =>
    Effect.tryPromise({
      try: () => readPack(path),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    }),
  )

/** A `.hat.json` file (the settings page's export: a hat without its id), in its one stored shape. Each way it can
 *  fail says which file, what is wrong with it and what a template file is: never the runtime's own error alone. */
const loadHat = (name: string) =>
  Effect.flatMap(here(name), (path) =>
    Effect.tryPromise({
      try: async () => {
        const said = (e: unknown) => (e instanceof Error ? e.message : String(e))
        const file = Bun.file(path)
        if (!(await file.exists()))
          throw new Error(
            `--hat ${name}: there is no file at ${path}. Give the path of a template exported from Settings (a .hat.json file).`,
          )
        let raw: unknown
        try {
          raw = JSON.parse(await file.text())
        } catch (e) {
          throw new Error(
            `--hat ${name}: the file is not JSON (${said(e)}). A template file is the .hat.json that Settings exports.`,
            { cause: e },
          )
        }
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
          throw new Error(
            `--hat ${name}: the file holds JSON but not a template: a template is an object with a name, a delivery and its message slots, as Settings exports it.`,
          )
        let decoded: Hat
        try {
          decoded = Schema.decodeUnknownSync(Hat)({ name: basename(path, ".hat.json"), ...raw, id: "file" })
        } catch (e) {
          throw new Error(
            `--hat ${name}: this is not a template as Settings exports it (${said(e)}). Export it again, or correct that field.`,
            { cause: e },
          )
        }
        const hat = normalizeHatDelivery(decoded)
        const problem = hatToolProblem(hat)
        if (problem) throw new Error(`--hat ${name}: ${problem}`)
        return hat
      },
      catch: (e) => (e as Error).message,
    }),
  )

const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => (e instanceof Error ? e.message : String(e)) })
const VIEW_PLACE = /^views\..+\.(?:html|css):\d+:\d+$/
const check = Command.make("check", { card }, ({ card: name }) =>
  Effect.gen(function* () {
    const json = yield* Json
    const path = yield* here(name)
    const report = yield* (yield* FileSystem.FileSystem).readFileString(path).pipe(
      Effect.match({
        onSuccess: checkCard,
        onFailure: (error): ReturnType<typeof checkCard> => ({
          diagnostics: [{ rule: "io", level: "error", path: name, message: error.message }],
          fields: [],
          fieldLines: [],
          greetings: [],
          sections: [],
          total: 0,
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
      if (report.diagnostics.some((d) => VIEW_PLACE.test(d.path)))
        yield* Console.log(
          "note: in views.<id>.html:<line>:<column> and views.<id>.css:<line>:<column>, line 1 is the first line inside the view's html: or css: block",
        )
      yield* Effect.forEach([...report.fieldLines, ...report.greetings], (line) => Console.log(line), { discard: true })
      yield* Effect.forEach(
        report.sections.filter((s) => s.tokens),
        (section) => Console.log(`${section.name} ~${section.tokens} tokens`),
        { discard: true },
      )
      yield* Console.log(`narrate document ~${report.total} tokens`)
    }
    const errors = report.diagnostics.filter((d) => d.level === "error").length
    if (errors) return yield* Effect.fail(`${name}: ${errors} error${errors === 1 ? "" : "s"}`)
  }),
).pipe(Command.withDescription("Validate YAML, Card schema, static lint, field drawing, openings and token estimates"))
const init = Command.make(
  "init",
  {
    id: Argument.String("id").pipe(Argument.withDescription("card id; writes <id>.yaml in the current directory")),
    template: Flag.Literals("template", templates).pipe(
      Flag.withDefault("rp"),
      Flag.withDescription("card template: rp | novel"),
    ),
  },
  ({ id, template }) =>
    Effect.gen(function* () {
      const content = yield* attempt(() => scaffold(id, template))
      const path = yield* here(`${id}.yaml`)
      yield* (yield* FileSystem.FileSystem).writeFileString(path, content, { flag: "wx" })
      yield* Console.log(`Created ${id}.yaml`)
    }),
).pipe(Command.withDescription("Scaffold a new <id>.yaml card from one of the four coordinate templates"))
const test = Command.make(
  "test",
  {
    card,
    scenario: Argument.String("scenario").pipe(
      Argument.optional,
      Argument.withDescription("optional scenario.yaml with scripted replies and state/event/lore assertions"),
    ),
    pack: Flag.String("pack").pipe(
      Flag.withDescription("mount a .pack.json or .yaml writing pack file for this test run"),
      Flag.optional,
    ),
  },
  ({ card: name, scenario, pack }) =>
    Effect.gen(function* () {
      const c = yield* load(name)
      const file = Option.isSome(scenario) ? yield* here(scenario.value) : undefined
      const source = file === undefined ? undefined : yield* (yield* FileSystem.FileSystem).readFileString(file)
      const value = yield* attempt(() => (source === undefined ? undefined : Bun.YAML.parse(source)))
      const overridePack = Option.isSome(pack) ? yield* here(pack.value) : undefined
      const loadedPack = yield* Effect.tryPromise({
        try: () => resolveScenarioPack(value, file, overridePack),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      })
      const results = yield* Effect.tryPromise({
        try: () => runScenario(c, value, loadedPack ? { pack: loadedPack } : undefined),
        catch: (e) => String(e),
      })
      yield* Console.log(`PASS ${results.length} step(s), zero model tokens`)
    }),
).pipe(Command.withDescription("Run deterministic zero-token smoke or scenario assertions against the fake model"))

const viewsOnly = ["scenario", "step"] as const
const stageOnly = ["events", "pin", "persona", "lore", "hat", "pack", "plain", "input", "note", "prose"] as const
const show = Command.make(
  "view",
  {
    card,
    events: Flag.String("events").pipe(
      Flag.withDescription("comma-separated turn events for lore offer preview (e.g. met,won)"),
      Flag.optional,
    ),
    pin: Flag.String("pin").pipe(
      Flag.withDescription("player-invoked lore resource id for this turn (e.g. secret or card:secret)"),
      Flag.optional,
    ),
    persona: Flag.String("persona").pipe(
      Flag.withDescription("override player persona text for slot and request assembly preview"),
      Flag.optional,
    ),
    pack: Flag.String("pack").pipe(
      Flag.withDescription("a .pack.json or .yaml writing pack file to preview with the card"),
      Flag.optional,
    ),
    plain: Flag.Boolean("plain").pipe(
      Flag.withDescription("preview with an empty player layer instead of the default starter pack"),
      Flag.withDefault(false),
    ),
    input: Flag.String("input").pipe(
      Flag.withDescription("sample player input text for lookup catalog matching and request assembly"),
      Flag.optional,
    ),
    note: Flag.String("note").pipe(Flag.withDescription("sample player note for request assembly"), Flag.optional),
    prose: Flag.String("prose").pipe(
      Flag.withDescription("sample narrator prose for polish or record stage preview"),
      Flag.optional,
    ),
    state: Flag.KeyValuePair("state").pipe(
      Flag.withDescription("field=value, set after the greeting; repeat the flag for more fields"),
      Flag.optional,
    ),
    greeting: Flag.Int("greeting").pipe(
      Flag.withDescription("select the greeting to preview (0-based)"),
      Flag.optional,
    ),
    stage: Flag.Literals("stage", viewStages).pipe(
      Flag.withDescription("the stage whose document to print (default narrate)"),
      Flag.optional,
    ),
    lore: Flag.Boolean("lore").pipe(
      Flag.withDescription("list every lore entry, the fully unlocked ones with no window included"),
      Flag.withDefault(false),
    ),
    hat: Flag.String("hat").pipe(
      Flag.withDescription("a .hat.json file to wear: its messages, and on narrate its delivery tool and wrap"),
      Flag.optional,
    ),
    views: Flag.Boolean("views").pipe(
      Flag.withDescription(
        "the card's in-stream views instead of a stage: each binding and what it resolves to, on the opening (--greeting) or after --scenario",
      ),
      Flag.withDefault(false),
    ),
    scenario: Flag.String("scenario").pipe(
      Flag.withDescription("with --views: play this scenario (card test's format) and read its last step's node"),
      Flag.optional,
    ),
    step: Flag.Int("step").pipe(
      Flag.withDescription("with --scenario: read the node step n leaves (1-based) instead of the last"),
      Flag.optional,
    ),
  },
  (o) =>
    Effect.gen(function* () {
      const {
        card: name,
        state,
        greeting,
        events,
        pin,
        persona,
        lore,
        hat,
        pack,
        plain: usePlain,
        input,
        note,
        prose,
      } = o
      const json = yield* Json
      const c = yield* load(name)
      const given = (k: (typeof viewsOnly)[number] | (typeof stageOnly)[number]) => {
        const v: boolean | Option.Option<unknown> = o[k]
        return typeof v === "boolean" ? v : Option.isSome(v)
      }
      if (o.views) {
        const stray = [...(Option.isSome(o.stage) ? ["stage"] : []), ...stageOnly.filter(given)]
        if (stray.length)
          return yield* Effect.fail(
            `${stray.map((k) => `--${k}`).join(", ")} ${stray.length === 1 ? "shapes" : "shape"} a stage's document, which --views does not print; drop ${stray.length === 1 ? "it" : "them"}, or drop --views`,
          )
        return yield* views(c, o, json)
      }
      const stray = viewsOnly.filter(given)
      if (stray.length)
        return yield* Effect.fail(
          `${stray.map((k) => `--${k}`).join(", ")} ${stray.length === 1 ? "goes" : "go"} with --views: add it to read the card's views`,
        )
      if (usePlain && Option.isSome(pack))
        return yield* Effect.fail("--plain conflicts with --pack: pass one or the other")
      const worn = Option.isSome(hat) ? yield* loadHat(hat.value) : undefined
      const rows = usePlain ? plain : Option.isSome(pack) ? { pack: yield* loadPack(pack.value) } : starter
      const v = yield* Effect.try({
        try: () =>
          view(
            c,
            { ...rows, ...(Option.isSome(persona) ? { persona: { name: "", text: persona.value } } : {}) },
            {
              state: Option.getOrUndefined(state),
              greeting: Option.getOrUndefined(greeting),
              stage: Option.getOrElse(o.stage, () => "narrate" as const),
              events: Option.getOrUndefined(events)?.split(",").filter(Boolean),
              pin: Option.getOrUndefined(pin),
              input: Option.getOrUndefined(input),
              note: Option.getOrUndefined(note),
              prose: Option.getOrUndefined(prose),
              lore,
              ...(worn && { hat: worn }),
              preparePure: bunPreparePure,
            },
          ),
        catch: (e) => (e as Error).message,
      })
      yield* Console.log(json ? JSON.stringify(v) : v.text)
    }),
).pipe(
  Command.withDescription(
    "Print the stage's document at a state, sectioned, with token estimates; with --views, what each of the card's views binds to",
  ),
)

/** `card view --views`: the views read on the node (support/view-node.ts), as text or JSON. */
const views = (
  c: Awaited<ReturnType<typeof readCard>>,
  o: {
    state: Option.Option<Record<string, string>>
    greeting: Option.Option<number>
    scenario: Option.Option<string>
    step: Option.Option<number>
  },
  json: boolean,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    let scenario: unknown
    let scenarioPath: string | undefined
    if (Option.isSome(o.scenario)) {
      const name = o.scenario.value
      scenarioPath = yield* here(name)
      const source = yield* fs
        .readFileString(scenarioPath)
        .pipe(Effect.mapError((e) => `--scenario ${name}: ${e.message}`))
      scenario = yield* attempt(() => Bun.YAML.parse(source))
    }
    const scenarioPack = yield* Effect.tryPromise({
      try: () => resolveScenarioPack(scenario, scenarioPath),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    })
    const input = yield* Effect.tryPromise({
      try: () =>
        viewNode(c, {
          greeting: Option.getOrUndefined(o.greeting),
          state: Option.getOrUndefined(o.state),
          step: Option.getOrUndefined(o.step),
          ...(scenario !== undefined && { scenario }),
          ...(scenarioPack !== undefined && { pack: scenarioPack }),
        }),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    })
    const reports = previewFrontendViews(input)
    const where = `${c.id} at ${JSON.stringify(input.node.state ?? input.node.latestContext?.state ?? {})}, ${input.where} (node ${input.node.id})`
    if (json)
      yield* Console.log(
        JSON.stringify({
          card: c.id,
          node: input.node.id,
          at: input.where,
          views: reports,
        }),
      )
    else yield* Console.log(`${where}\n${formatFrontendPreview(reports)}`)
  })

const types = Command.make(
  "types",
  {
    card,
    out: Flag.String("out").pipe(Flag.optional, Flag.withDescription("write tavern.d.ts to this file path")),
  },
  ({ card: name, out }) =>
    Effect.gen(function* () {
      const c = yield* load(name)
      const dts = renderFrontendDts(c)
      if (Option.isSome(out)) {
        const target = yield* here(out.value)
        const fs = yield* FileSystem.FileSystem
        yield* fs.writeFileString(target, dts).pipe(Effect.mapError((e) => e.message))
      } else {
        yield* Console.log(dts)
      }
    }),
).pipe(Command.withDescription("Emit card-specific tavern.d.ts type declarations for frontend view authoring"))

const dev = Command.make(
  "dev",
  {
    card,
    port: Flag.Int("port").pipe(Flag.optional, Flag.withDescription("local port to listen on (default: random)")),
    view: Flag.String("view").pipe(Flag.optional, Flag.withDescription("only preview a single view id")),
  },
  ({ card: name, port, view: viewId }) =>
    Effect.gen(function* () {
      const cardPath = yield* here(name)
      const server = yield* Effect.tryPromise({
        try: () =>
          startCardDevServer(cardPath, {
            port: Option.getOrUndefined(port),
            viewId: Option.getOrUndefined(viewId),
          }),
        catch: (e) => (e instanceof Error ? e.message : String(e)),
      })
      yield* Console.log(`tavern card dev listening at ${server.url} (Ctrl-C to stop)`)
      yield* Effect.callback<void>((resume) => {
        const stop = () => {
          server.close()
          resume(Effect.void)
        }
        process.once("SIGINT", stop)
        process.once("SIGTERM", stop)
        return Effect.sync(() => {
          process.off("SIGINT", stop)
          process.off("SIGTERM", stop)
          server.close()
        })
      })
    }),
).pipe(Command.withDescription("Serve a live-reloading local preview of a card's frontend views"))

/** The offline authoring commands (`init`, `check`, `view`, `test`, `types`, `dev`). */
export const authorCommands = [init, check, show, test, types, dev] as const
