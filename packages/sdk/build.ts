// The package as it is published: `vp pack` (vite.config.ts) builds dist/, and this writes dist/package.json around it:
// one export per public subpath, its module and its types; `effect` as the caller's own; the version the release's tag
// gives (`VERSION`, as the server binary takes it), `0.0.0-dev` for a build by hand. Its types then check as a
// caller's project reads them, with neither Node's types nor Bun's, or there is no package.
import { mkdirSync, rmSync, symlinkSync } from "node:fs"
import pkg from "./package.json" with { type: "json" }

const version = Bun.env["VERSION"] ?? "0.0.0-dev"
const exported = Object.fromEntries(
  Object.keys(pkg.exports).map((path) => {
    const name = path === "." ? "index" : path.slice(2)
    return [path, { types: `./${name}.d.ts`, import: `./${name}.js` }]
  }),
)

// every subpath has its module and its types, or there is no package
for (const [path, files] of Object.entries(exported))
  for (const f of Object.values(files))
    if (!(await Bun.file(new URL(`dist/${f}`, import.meta.url)).exists())) throw new Error(`${path}: no ${f} in dist`)

await Bun.write(
  new URL("dist/package.json", import.meta.url),
  `${JSON.stringify(
    {
      name: pkg.name,
      version,
      license: pkg.license,
      description:
        "Effect Tavern's capabilities as a library: roles, polish, prompt, world, context and a whole story.",
      keywords: ["effect", "roleplay", "interactive-fiction", "llm", "context-engine", "ai"],
      homepage: "https://tavern.piepia.space/reference/sdk/",
      repository: {
        type: "git",
        url: "git+https://github.com/piepiaspace/effect-tavern.git",
        directory: "packages/sdk",
      },
      bugs: {
        url: "https://github.com/piepiaspace/effect-tavern/issues",
      },
      publishConfig: {
        access: "public",
      },
      type: "module",
      sideEffects: false,
      exports: exported,
      // `effect` is the caller's, whose Effect values the Effect faces share; the types name JSON Schema's
      peerDependencies: { effect: `^${pkg.dependencies.effect}` },
      dependencies: { "@types/json-schema": `^${pkg.devDependencies["@types/json-schema"]}` },
    },
    null,
    2,
  )}\n`,
)
await Bun.write(new URL("dist/README.md", import.meta.url), Bun.file(new URL("README.md", import.meta.url)))
await Bun.write(new URL("dist/LICENSE", import.meta.url), Bun.file(new URL("LICENSE", import.meta.url)))

// The ai SDK's types name Node's `Buffer` among the bytes a message may carry; a caller in a browser has no such global.
// Each chunk that names it reads it as the bytes it is (a Buffer is a Uint8Array).
for (const name of new Bun.Glob("**/*.d.ts").scanSync(new URL("dist", import.meta.url).pathname)) {
  const types = Bun.file(new URL(`dist/${name}`, import.meta.url))
  const text = await types.text()
  if (/[|(<,:]\s*Buffer\b/.test(text) && !/\btype Buffer\b/.test(text))
    await Bun.write(
      types,
      `${text}\n/** Node's bytes, as a caller with no Node types reads them. */\ntype Buffer = Uint8Array;\n`,
    )
}

// a caller's project: the package as installed (its exports), `effect` and the JSON Schema types beside it, no global types
const consumer = new URL("node_modules/.cache/types-check/", import.meta.url).pathname
rmSync(consumer, { recursive: true, force: true })
mkdirSync(`${consumer}node_modules/@effect-tavern`, { recursive: true })
symlinkSync(new URL("dist", import.meta.url).pathname, `${consumer}node_modules/@effect-tavern/sdk`)
const subpaths = Object.keys(pkg.exports).map((path) => `@effect-tavern/sdk${path.slice(1)}`)
const consumerExpressions = `
import {
  agentTool,
  BUILTIN_AGENTS,
  compileAgentPrompt,
  makeAgentMailbox,
  runAgent,
  streamAgent,
  type AgentDefinition,
  type AgentEvent,
} from "@effect-tavern/sdk/agent"
import { agentTool as agentToolEffect, runAgent as runAgentEffect } from "@effect-tavern/sdk/agent/effect"
import { Effect, Schema } from "effect"
import { polish } from "@effect-tavern/sdk/polish"
import { polish as polishEffect } from "@effect-tavern/sdk/polish/effect"
import { compileNarratePrompt, compileOffstagePrompt } from "@effect-tavern/sdk/prompt"
import { createWorld } from "@effect-tavern/sdk/world"
import { narrate } from "@effect-tavern/sdk/narrate"
import { record, theater } from "@effect-tavern/sdk/record"
import { createContextEngine, inMemoryContextPort, type MemoryStorePort } from "@effect-tavern/sdk/context"
import {
  createStorySession,
  createStoryStore,
  type CardInput,
  type LocalStory,
  type StoryRows,
} from "@effect-tavern/sdk/story"
import { createStorySession as createStorySessionEffect } from "@effect-tavern/sdk/story/effect"
import { buildFrontendDocument, eligibleNodeViews, projectFrontendSnapshot } from "@effect-tavern/sdk/frontend"

export async function verifyConsumerSurface() {
  const model = { url: "https://example.invalid/v1", key: "", model: "demo" }
  await polish({ prose: "短句。", minLength: 0, lexicon: [{ id: "h", pattern: "短" }], model })
  const polishedEffect = polishEffect({
    prose: "短句。",
    minLength: 0,
    pack: { id: "p", name: "Pack", lexicon: [{ id: "h", pattern: "短" }] },
    model,
  })
  void polishedEffect

  const clerk = {
    id: "app:clerk",
    name: "Clerk",
    description: "Dates a record.",
    capabilities: [],
    knowledge: [],
    works: {
      date: {
        prompt: { parts: [{ kind: "input", slot: "record" }] },
        packs: [],
        completion: { kind: "json", exploration: { maxSteps: 3 } },
        cadence: "oneshot",
        budget: {},
      },
    },
  } satisfies AgentDefinition
  const dating = {
    agent: clerk,
    work: "date",
    materials: { record: "The bridge." },
    outputSchema: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
    model,
  }
  const events: AgentEvent[] = []
  const dated = await runAgent({
    ...dating,
    tools: {
      look: agentTool({
        description: "Look.",
        input: { type: "object", properties: { of: { type: "string" } }, required: ["of"] },
        execute: ({ of }: { of: string }) => of.length,
      }),
    },
    validate: (value) => ({ ok: true, value: new Date(JSON.stringify(value)) }),
    mailbox: makeAgentMailbox(),
    onEvent: (event) => void events.push(event),
  })
  const at: number | undefined = dated.kind === "json" ? dated.value.getTime() : undefined
  void [at, dated.prompt.messages, dated.prompt.traces, dated.prompt.omitted, dated.usage.output]
  for await (const frame of streamAgent(dating)) void frame.kind
  void runAgentEffect({
    ...dating,
    tools: {
      look: agentToolEffect({
        description: "Look.",
        input: Schema.Struct({ of: Schema.String }),
        execute: ({ of }) => Effect.succeed(of.length),
      }),
    },
  })
  void compileAgentPrompt({ agent: BUILTIN_AGENTS[0], work: "narrate", materials: { input: "走" } }).instructions.system

  const turns = [{ id: 1, input: "走", prose: "起雾了。" }]
  const port = inMemoryContextPort(turns)
  const branch = port.readBranch(turns[0].id)
  const notes = [...port.readNotes(turns[0].id).values()]
  const bodies = port.readNoteBodies(notes.map((n) => n.bodyHash))
  const bodyText: string | undefined = notes[0] ? bodies.get(notes[0].bodyHash) : undefined
  const reopened = inMemoryContextPort(port.toJSON())
  void [branch, bodyText, reopened]

  const customPort: MemoryStorePort = {
    readBranch: (anchor) => port.readBranch(anchor),
    readNotes: (anchor) => port.readNotes(anchor),
    readNoteBodies: (hashes) => new Map(hashes.map((h) => [h, ""] as const)),
    commitNotes: (anchor, delta) => port.commitNotes(anchor, delta),
  }

  const card = {
    id: "road",
    title: "山路",
    version: "1.0",
    source: "hand" as const,
    fiction: [],
    greetings: [],
    guard: [],
    lore: [],
    theaters: [{ id: "mood", text: "Mood." }],
    views: [{ id: "hud", consumes: ["mood"], html: "<div></div>" }],
  } satisfies CardInput

  const rows: StoryRows = {
    pack: { id: "pack-1", name: "Pack", theaters: [{ id: "aside", text: "Aside." }] },
    local: { id: "local-1", name: "Local", card: "road", persona: "p-1" },
    persona: { id: "p-1", name: "Traveller", text: "On foot." },
  }

  compileNarratePrompt({ card, rows, input: { text: "走", invoke: ["card:guide"] } })
  compileNarratePrompt({ card, rows, turns, input: { text: "走" } })
  compileOffstagePrompt({
    stage: "polish",
    input: { prose: "短句。", minLength: 0, lexicon: [{ id: "h", pattern: "短" }] },
  })

  const engine = createContextEngine({ port: customPort, model })
  await engine.retrieve(turns[0].id, { card, rows, input: { text: "走" } })
  await engine.consolidate(turns[0].id)

  await narrate({ card, rows, turns, input: { text: "走" }, model })
  await theater({
    theater: { id: "mood", text: "Mood." },
    scene: { kind: "prose", prose: "起雾了。" },
    mode: "demand",
    context: {},
    model,
  })

  const world = await createWorld({
    state: { schema: { type: "object", properties: { mile: { type: "integer" } } }, initial: { mile: 0 } },
    logic: "export function act(s) { return { state: s } }",
  })
  await record({
    stateSpec: world.stateSpec,
    logic: world.logic,
    priorState: world.initial,
    scene: { kind: "prose", prose: "起雾了。" },
    model,
  })

  const store = createStoryStore()
  const headless = await createStorySession({ card, rows, store })
  await headless.previewAct({ type: "walk" })
  await createStorySession({ card, rows, model, store: createStoryStore(store.toJSON()) })
  await createStorySession({ card, model: (slot) => (slot === "narrate" ? model : undefined) })
  const effectStory = createStorySessionEffect({ card })
  void effectStory

  const decodedCard = card as LocalStory["card"]
  await createStorySession({ card: decodedCard })

  const view = card.views[0]
  const snapshot = projectFrontendSnapshot({
    view,
    latest: true,
    interactive: true,
    status: { phase: "idle", busy: false, streaming: false, runId: null },
    revision: "r.1",
    state: {},
    turn: null,
  })
  buildFrontendDocument({ view, snapshot })
  eligibleNodeViews(card.views, { head: true, theater: {} })
}
`
await Bun.write(
  `${consumer}consumer.ts`,
  subpaths.map((path, i) => `import * as m${i} from "${path}"\n`).join("") +
    `export const all = [${subpaths.map((_, i) => `m${i}`).join(", ")}]\n` +
    consumerExpressions,
)
await Bun.write(
  `${consumer}tsconfig.json`,
  JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      target: "es2023",
      lib: ["es2023", "dom"],
      module: "nodenext",
      moduleResolution: "nodenext",
      types: [],
    },
    files: ["consumer.ts"],
  }),
)
await Bun.write(`${consumer}package.json`, JSON.stringify({ type: "module", private: true }))
const tsc = Bun.spawnSync([new URL("node_modules/.bin/tsc", import.meta.url).pathname, "-p", consumer], {
  stdout: "pipe",
  stderr: "pipe",
})
if (tsc.exitCode !== 0)
  throw new Error(
    `the published types do not check for a caller with no Node or Bun types:\n${tsc.stdout.toString()}${tsc.stderr.toString()}`,
  )
