// Offline authoring commands (`tavern card init|check|view|test|types|bundle`, run by the tree in packages/server/bin/tavern.ts);
// pure preview lives in src/view.ts, view snapshots in src/frontend/project.ts. They read files against `Here` (cli.ts) and print through the tree's Console.
import { basename } from "node:path"
import { Console, Context, Effect, FileSystem, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { here, Json } from "./cli.ts"
import { checkSource, readCard, scaffold, templates, unreadable } from "../support/author.ts"
import { isZip, packCardZip, textSource, zipSource, type ReadSource } from "../src/bundle.ts"
import { readPack, resolveScenarioPack } from "../support/pack.ts"
import { playScenario, scenarioNoteText } from "../support/scenario.ts"
import { Hat, hatToolProblem, normalizeHatDelivery } from "../src/fragment.ts"
import { view, viewStages } from "../src/view.ts"
import { renderFrontendDts } from "../src/frontend/dts.ts"
import { formatFrontendPreview, previewFrontendViews } from "../src/frontend/project.ts"
import { plain, starter } from "../support/rows.ts"
import { bunPreparePure } from "../support/sandbox.ts"
import { viewNode } from "../support/view-node.ts"

const card = Argument.String("card").pipe(Argument.withDescription("path to a .yaml card file"))

/** A card file alone, or a .zip by its first bytes. */
const fileSource = async (path: string): Promise<ReadSource> => {
  const bytes = await Bun.file(path).bytes()
  return isZip(bytes) ? zipSource(bytes) : textSource(new TextDecoder().decode(bytes), basename(path))
}
/** How `check` and `bundle` open what they are pointed at. The tree provides the reader that also takes a card folder,
 *  or a card file with the files beside it (server read-source-dir.ts `sourceForPath`); alone, a card file or a .zip. */
export const CardSource = Context.Reference<(path: string) => Promise<ReadSource>>("tavern/CardSource", {
  defaultValue: () => fileSource,
})
const bundled = Argument.String("card").pipe(
  Argument.withDescription("a card folder, a .yaml card file with its files beside it, or a .zip"),
)
/** The card at `name` and the files it names, checked (support/author.ts `checkSource`). */
const checked = (name: string) =>
  Effect.gen(function* () {
    const path = yield* here(name)
    const open = yield* CardSource
    return yield* Effect.tryPromise({
      try: () =>
        open(path).then(
          (source) => checkSource(source, name),
          (e) => ({ report: unreadable(name, e), text: undefined, assets: [] }),
        ),
      catch: (e) => (e instanceof Error ? e.message : String(e)),
    })
  })
const line = (d: { level: string; rule: string; path: string; message: string; hint?: string }) =>
  `${d.level} ${d.rule} ${d.path}: ${d.message}${d.hint ? `\n    hint: ${d.hint}` : ""}`
const errorCount = (name: string, diagnostics: readonly { level: string }[]) => {
  const errors = diagnostics.filter((d) => d.level === "error").length
  return errors ? Effect.fail(`${name}: ${errors} error${errors === 1 ? "" : "s"}`) : Effect.void
}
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
const check = Command.make("check", { card: bundled }, ({ card: name }) =>
  Effect.gen(function* () {
    const json = yield* Json
    const { report } = yield* checked(name)
    if (json) yield* Console.log(JSON.stringify(report))
    else {
      yield* Effect.forEach(report.diagnostics, (d) => Console.log(line(d)), { discard: true })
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
    yield* errorCount(name, report.diagnostics)
  }),
).pipe(
  Command.withDescription(
    "Validate YAML, Card schema, static lint, the card's own files, field drawing, openings and token estimates",
  ),
)
const bundle = Command.make(
  "bundle",
  {
    card: bundled,
    output: Flag.String("output").pipe(Flag.withAlias("o"), Flag.withDescription("the .zip to write")),
  },
  ({ card: name, output }) =>
    Effect.gen(function* () {
      const json = yield* Json
      const { report, text, assets } = yield* checked(name)
      // what check says, every line: a bundle is written only of a card that installs
      if (!json) yield* Effect.forEach(report.diagnostics, (d) => Console.log(line(d)), { discard: true })
      yield* errorCount(name, report.diagnostics)
      const zip = packCardZip({ cardText: text!, assets })
      const target = yield* here(output)
      yield* (yield* FileSystem.FileSystem).writeFile(target, zip).pipe(Effect.mapError((e) => e.message))
      const files = assets.map(([path]) => path)
      yield* Console.log(
        json
          ? JSON.stringify({ output, files, bytes: zip.byteLength })
          : `Wrote ${output}: the card and ${files.length} file${files.length === 1 ? "" : "s"}, ${zip.byteLength} bytes`,
      )
    }),
).pipe(
  Command.withDescription(
    "Pack a card and only the files it names into a .zip (card.yaml at its root), refusing one that check refuses",
  ),
)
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
      const json = yield* Json
      const { results, notes } = yield* Effect.tryPromise({
        try: () => playScenario(c, value, loadedPack ? { pack: loadedPack } : undefined),
        catch: (e) => String(e),
      })
      if (json) yield* Console.log(JSON.stringify({ steps: results.length, notes }))
      else {
        yield* Console.log(`PASS ${results.length} step(s), zero model tokens`)
        yield* Effect.forEach(notes, (n) => Console.log(`note: ${scenarioNoteText(n)}`), { discard: true })
      }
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
      Flag.withDescription("sample player line; with none (and no --note or --pin) a turn asks lookup nothing"),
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
      Flag.withDescription(
        "a .hat.json file to wear (never on lookup): its messages, and on narrate its delivery tool and wrap",
      ),
      Flag.optional,
    ),
    views: Flag.Boolean("views").pipe(
      Flag.withDescription(
        "the card's views instead of a stage: where each mounts and what it reads, on the opening (--greeting) and the empty story before it, or after --scenario",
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

/** `card view --views`: the views read on the node (support/view-node.ts), and on an opening the same story before its
 *  first turn, as text or JSON. A card with no opening reads the empty story alone. */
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
    const before = input.before && previewFrontendViews(input.before)
    const node = input.node
    const state = node ? (node.state ?? {}) : input.compiledState.initial
    const where = `${c.id} at ${JSON.stringify(state)}, ${input.where}${node ? ` (node ${node.id})` : ""}`
    if (json)
      yield* Console.log(
        JSON.stringify({
          card: c.id,
          node: node?.id ?? null,
          at: input.where,
          views: reports,
          ...(before && { empty: before }),
        }),
      )
    else
      yield* Console.log(
        `${where}\n${formatFrontendPreview(reports)}${before ? `\nbefore its first turn, an empty story\n${formatFrontendPreview(before)}` : ""}`,
      )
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

/** The offline authoring commands (`init`, `check`, `view`, `test`, `types`, `bundle`). */
export const authorCommands = [init, check, show, test, types, bundle] as const
