# @effect-tavern/sdk

Effect Tavern's capabilities, branching story sessions, and sandboxed view host as a standalone library. Every call takes plain JSON and returns plain JSON, running either in your own process/browser or against a running `tavern serve`.

## Install and dependencies

Install `@effect-tavern/sdk` and its `effect` peer dependency from npm (each GitHub Release also attaches a `.tgz` tarball mirror, or build locally into `packages/sdk/dist`):

```sh
npm install @effect-tavern/sdk effect

# Or build packages/sdk/dist from a local checkout
cd packages/sdk && bun run build
```

Each capability subpath has two faces:

- `@effect-tavern/sdk/polish` gives standard Promises and async iterables—**zero Effect knowledge required**.
- `@effect-tavern/sdk/polish/effect` gives Effects and Streams when your app already uses Effect.
- `quickjs-wasi` is only needed when you load `quickjs-wasi/quickjs.wasm` bytes into `@effect-tavern/sdk/sandbox` to run `card.logic` or Code Mode; no other subpath bundles QuickJS.

## Where calls run and browser boundaries

- **Embedded (in-process or browser)**: pass `model: { url, key, model }` (OpenAI-compatible by default; add `format: "anthropic"` or `format: "gemini"`, or pass a custom `fetch`). In a browser, requests go directly to a CORS-accessible model endpoint (or your own proxy via `fetch`), and keys stay in your client/process.
- **Remote (`tavern serve`)**: pass `model: tavern("http://127.0.0.1:7777")` (imported from `@effect-tavern/sdk`). Runs on `tavern serve`'s configured models and routing with no keys sent. Works from Node, Bun, CLI scripts, trusted backends, or same-origin pages served by `tavern`; arbitrary cross-origin web pages receive `403` from `tavern serve`'s origin gate so untrusted sites cannot spend your model quota.

Calls that accept `decision` can use a dedicated probability service alongside the language model. Pass `{ driver: "google" | "openai" | "typesafe", key, model?, url?, headers?, fetch? }`. When `model` is omitted, the SDK uses that driver's configured model. For example, `lookup({ ..., model: languageModel, decision: { driver: "google", key: decisionKey } })` runs lookup triage with Google Decisions while the lookup stage uses `languageModel`.

## Level 1: one capability

```ts
import { polish } from "@effect-tavern/sdk/polish"

const out = await polish({
  prose: '"Don\'t look back," she whispered. His knuckles turned white on the latch before he pushed the door open.',
  minLength: 0,
  lexicon: [{ id: "knuckles", label: "White knuckles", pattern: "knuckles.{0,16}?white", tag: "cliche" }],
  model: {
    url: "https://api.example.com/v1",
    key: apiKey, // env var in Node/Bun, or user token / proxy fetch in browser
    model: "gpt-5",
  },
})

console.log({
  prose: out.prose, // dialogue inside quotes is protected; only matching narration spans are rewritten
  changed: out.changed, // whether a rewrite was spliced in
  rawProse: out.rawProse, // original prose (present when changed is true)
  callsMade: out.callsMade, // model requests sent (0 when nothing hit)
})
```

- **`minLength` (default `200` chars)**: Short texts under 200 characters skip lexicon rules, cross-turn echo (`recentProse`), and pack judges/motifs by default so one-liners incur zero LLM cost in chat; pass `minLength: 0` when testing or polishing short replies. Story constraints in `guard` do not use `minLength` and check paragraphs whenever `guard` rules and a `decision` model are provided.
- Failures reject with a `CapabilityError` (`code`: `model-fault`, `no-model`, `rejected`, `sandbox-fault`, `unreachable`, etc.).
- Other single-capability subpaths: `/narrate` (`narrate`, `narrateStream`), `/record` (`record`, `theater`, `judgeTheaters`, `divert`), `/context` (`lookup`, `consolidateDream`), `/world` (`act`, `patch`, `holds`, `story`), `/prompt` (`compileNarratePrompt`, `compileOffstagePrompt`), and `/agent` ([one role](#one-role)).

### Roles

Each stage is worked by a role, as it is in a tavern: Narrator writes and polishes, Worldkeeper looks up, records, keeps notes and writes theaters. The role and the model's tool support decide between one request and a loop; `execution: "direct" | "agent"` overrides that for one call. Pass `roles` to run them with settings of your own:

```ts
const letter = await theater({
  model,
  theater: { id: "letter", text: "A letter she never sends.", agentRef: "scribe" },
  mode: "demand",
  scene: { kind: "prose", prose },
  context: { state },
  roles: {
    settings: { [`card:${card.id}:scribe`]: { works: { product: { effort: "low", userAdditions: "In verse." } } } },
    hats, // the Hats those settings name
    card: { id: card.id, agents: card.agents }, // the companions a theater's `agentRef` names
  },
})
```

`compileNarratePrompt` and `compileOffstagePrompt` take the same `roles`, and `createStorySession` takes its `settings` and `hats`. A tavern brings its own roles and ignores these; there, a theater names its card with `cardId`.

### One role

`/agent` runs one work of a role alone: one that ships by its id, or your own as plain data (`AgentDefinition`), with this call's settings (`delta`) and `hat` over it. The ids are the same in process and on a tavern: the four a tavern runs on (`BUILTIN_AGENTS`) and the media companions `companion:illustrator` and `companion:voice` (`COMPANION_AGENTS`); `HOUSE_AGENTS` is all of them.

```ts
import { agentTool, runAgent, type AgentDefinition } from "@effect-tavern/sdk/agent"

const archivist = {
  id: "app:archivist",
  name: "Archivist",
  description: "Dates a town's records.",
  capabilities: [],
  knowledge: [],
  works: {
    date: {
      prompt: {
        parts: [
          { kind: "literal", role: "system", zone: "static", text: "Date the record." },
          { kind: "additions" }, // the settings' own words
          { kind: "input", slot: "record" }, // the call's words
        ],
      },
      packs: [],
      completion: { kind: "json", exploration: { maxSteps: 4 } },
      cadence: "oneshot",
      budget: {},
    },
  },
} satisfies AgentDefinition

const out = await runAgent({
  agent: archivist, // or an id: "builtin:narrator"
  work: "date",
  materials: { record: "The stone bridge replaced the ferry." },
  outputSchema: { type: "object", properties: { year: { type: "integer" } }, required: ["year"] },
  tools: {
    search: agentTool({
      description: "Search the ledger for a word.",
      input: { type: "object", properties: { word: { type: "string" } }, required: ["word"] },
      execute: ({ word }) => ledger.search(String(word)), // JSON; an Effect Schema as `input` types it
    }),
  },
  validate: (value) => {
    const { year } = value as { year: number }
    return year > 1000 ? { ok: true, value: year } : { ok: false, message: "a year has four digits" }
  },
  model,
})
if (out.kind === "json") console.log(out.value, out.prompt.traces, out.usage)
```

- The result is by `kind`: `prose`, `text`, `json` or `decision`, each with the first request as sent (`prompt.messages`, `traces`, `omitted`), `usage` and `steps`. `compileAgentPrompt` compiles the document with no model.
- `streamAgent` yields the text as it is written, then one `output` frame. A `break` or `signal` cancels it, and `signal` cancels `runAgent` too; after an abort both throw. A tavern's stream that breaks off, or ends with no output, throws `unreachable` from either.
- A JSON answer's `value` is typed as JSON. Pass `validate` to check it: `value` is then what `validate` returned.
- The work stands alone. No story, no node and no media lease is made for it, so `companion:illustrator` answers with what the `tools` you pass gave it. Media that lands on a story's turn is made by the story's own commands (`/story`), where its host lends media tools.
- `tools` or a `mailbox` make the work a loop. A tool result over 8 KiB is read a page at a time through `read_output`; a refusal by `validate` goes back to the model as `invalid_commit`; the last step is kept for the answer.
- With `model: tavern(url)` the same call runs there. `tools`, `validate`, `mailbox` and `onEvent` stay in process, and a tavern refuses them.

### Lookup leads

`lookup` and `memory.retrieve` accept up to 200 ranked leads. Supply the full card so an agent can still search beyond the suggestions.

```ts
const found = await lookup({
  card,
  model,
  input: { text: "Who rescued Lee?" },
  leads: [
    { resourceId: "card:diver", evidence: { sourceId: "card:log", quote: "The diver rescued Lee." } },
    { resourceId: "card:harbor" },
  ],
})
```

Use a readable, unread entry or `#section` for each ID. A section can still be suggested after its parent becomes resident. A quote must be a nonblank, contiguous passage of at most 320 UTF-16 code units in a different resource. Lookup checks the current source body and omits the quote if it cannot verify the text or the source still requires a `judge`. A lead leaves the target's own criterion in force.

Verified passages inform the relevant decision questions and the lookup catalog. The decision pass must fit the entire eligible set, including sections and dormant notes, within 200 questions and 36,000 serialized characters. Otherwise the lookup model takes over. A lead never delivers a resource or forwards a passage to the narrator. Use `found.deliveries` for the selected resources.

The model can deliver up to eight resources, counting any unheld parent required by a section. Only turns with dormant notes offer `recallNotes`, with up to eight keys. Invalid selections fail together. If too many high-confidence hits compete for either limit, the lookup model chooses among them. Check `found.stages.lookup` for a failed lookup even when a validated fallback supplied results.

## Level 2: composed with no session

Connect `world.act` → `memory.retrieve` → `compileNarratePrompt` over your own state and history store:

```ts
import { createSandbox } from "@effect-tavern/sdk/sandbox"
import { createWorld } from "@effect-tavern/sdk/world"
import { createContextEngine, inMemoryContextPort } from "@effect-tavern/sdk/context"
import { compileNarratePrompt } from "@effect-tavern/sdk/prompt"

const sandbox = await createSandbox(quickjsWasmBytes) // quickjs-wasi/quickjs.wasm, loaded by you
const world = await createWorld({ state: card.state, logic: card.logic, storybook: card.storybook, sandbox })
const step = world.act({ state: world.initial, action: { type: "travel", payload: { miles: 12 } }, node: 1 })

const port = inMemoryContextPort(turns) // plain number turn IDs; save via port.toJSON() or implement MemoryStorePort
const memory = createContextEngine({ port, model, sandbox }) // pass sandbox whenever card.logic is present
const found = await memory.retrieve(turns.at(-1)?.id ?? null, {
  card,
  state: step.state,
  events: step.events,
  turnNarrative: step.narrative, // what the act told already happened: recall reads the scene it leaves (with no line, only judged entries and dormant notes)
  budget: { ceiling: 64_000 }, // the recent transcript you send the narrator: notes whose turns it cuts may be recalled
  input: { text: "Make camp by the ford." },
})

const prompt = compileNarratePrompt({
  card,
  context: { state: step.state, derived: step.derived },
  turns, // folds exchanges and silent `told` steps into `<world_interlude>` in order (or pass plain `{ role, text }` `history`)
  interlude: step.narrative,
  told: found.deliveries,
  recalledNotes: found.recalledNotes,
  events: step.events,
  input: { text: "Make camp by the ford." },
  wire: { format: "anthropic" },
})
```

## Level 3: a whole story

`createStorySession` accepts plain JSON `card` objects directly, and `model` is optional on local sessions (zero-model worlds run, save, and reopen with no model configured; stages needing a model fail cleanly with `no-model` while keeping committed actions and facts intact):

```ts
import { createStorySession, createStoryStore } from "@effect-tavern/sdk/story"

const store = createStoryStore(savedJson) // omit argument for a fresh story; store.toJSON() saves it
const session = await createStorySession({ card, model, store, sandbox }) // omit sandbox when card has no logic

for await (const event of session.execute({ kind: "advance", input: { text: "Knock." } })) {
  if (event.kind === "delta" && event.part.type === "text-delta") {
    process.stdout.write(event.part.text)
  } else if (event.kind === "change" && event.node) {
    console.log("landed:", event.node.id, event.node.proseStatus, event.revision)
  } else if (event.kind === "error") {
    console.error("failed:", event.phase, event.code, event.message)
  }
}

const snapshot = store.toJSON()
await session.close()
```

- `execute` accepts `advance`, `greet`, `act`, `swipe`, `reword`, `edit`, `runStage`, `skipStage`, `checkout`, and other story commands. Command-level failures arrive as the stream's final `error` event (never thrown), while non-fatal post-stage faults after prose or facts have landed are recorded on `node.stages`.
- Session methods: `stop(target?)` (a run ID, or a turn's media), `timeline()`, `previewAct(action, given?)`, and `close()`.
- Remote stories: `createStorySession({ tavern: tavern(url), story: id })`.
- One holder at a time: never open two live sessions over the same `StoryStore`.

### Pictures and sound

A media companion works in a local story once you give its role tools. Your tool stores the bytes and names them by hash; the turn keeps the hash.

```ts
const session = await createStorySession({
  card,
  model,
  store,
  mediaAgents: ["companion:illustrator"], // made by itself after each turn; absent, only the `media` command makes any
  mediaTools: {
    "companion:illustrator": [
      {
        name: "paint",
        description: "Paint one scene.",
        input: { type: "object", properties: { scene: { type: "string" } }, required: ["scene"] },
        call: async (input, { signal }) => {
          const { hash } = await studio.paint(input, signal) // your own store keeps the bytes
          return { media: [{ hash, ext: "webp", mime: "image/webp", kind: "image" }] }
        },
      },
    ],
  },
})

await session.stop({ node: 12 }) // everything being made for this turn
await session.stop({ node: 12, agent: "companion:illustrator" }) // one role's
await session.stop({ node: 12, item: itemId }) // one item being made again
```

- The role can be `companion:illustrator`, `companion:voice` or one of the card's own (`card:<card>:<id>`). An ID that makes no media is refused when the session opens.
- `{ kind: "media" }` asks for media on a turn, and `{ kind: "removeMedia", itemId }` takes one item off. With no tool for the role, `media` ends in an `error` event with code `no-media-tools`.
- A media `stop` leaves what the turn already holds. `stop()` and `stop(runId)` stop a run and leave media alone. A remote story takes the same `stop` calls, and uses the tavern's own companions and tools.

## Host card views in your page

Use `@effect-tavern/sdk/frontend` (includes browser-side TypeScript stripping for view scripts) or `@effect-tavern/sdk/frontend/host` (browser-lean host without `sucrase`, for precompiled or plain-JS view scripts):

```ts
import { buildFrontendDocument, mountFrontendHost, RpcRefused, snapshotAt } from "@effect-tavern/sdk/frontend"

// Set sandbox="allow-scripts" BEFORE srcdoc so the iframe stays opaque-origin
iframe.setAttribute("sandbox", "allow-scripts")

const initialSnapshot = snapshotAt({
  view,
  node: headNode,
  compiledState,
  turn: committedTurn,
  latest: true,
  interactive: true,
  status: { phase: "idle", busy: false, streaming: false, runId: null },
  revision,
})

const host = mountFrontendHost(iframe, {
  viewId: view.id,
  initialSnapshot,
  history: view.history,
  onControl: (signal) => {
    if (signal.action === "stop") void session.stop(signal.runId)
  },
  onRpc: async (call) => {
    if (call.method === "previewAct") {
      return { value: await session.previewAct(call.action, { state: call.state, seed: call.seed }) }
    }
    if (call.method === "command") {
      for await (const event of session.execute(call.command)) {
        if (event.kind === "error") {
          const snapshot = await projectLatestSnapshot()
          throw new RpcRefused({ code: event.code, message: event.message, revision: snapshot.revision, snapshot })
        }
      }
      return { snapshot: await projectLatestSnapshot() }
    }
    return {}
  },
})

iframe.srcdoc = buildFrontendDocument({ view, snapshot: initialSnapshot })
// Drive live frames via host.pushSnapshot("update", next), host.pushDraft(...), host.pushStatus(...), and host.close()
```

### Media in a view

`address` maps `/__media/<hash>.<ext>` to a URL your page can load. Return `undefined` and the item reaches the view with no `src`.

```ts
import { committedTurn, lightboxItem, type TurnAudio, type TurnIllustration } from "@effect-tavern/sdk/frontend"

const media = { catalogs: card.catalogs, resolveTarget, address: (path: string) => `${mediaOrigin}${path}` }
const turn = committedTurn(node, number, siblings, media)
const pictures: readonly TurnIllustration[] = turn.illustrations // kind: "catalog" | "generated"
const sounds: readonly TurnAudio[] = turn.audio

// a view calls tavern.lightbox(picture.agent, picture.itemId) for a made one
onLightbox: (catalog, item) => {
  const picture = lightboxItem(latestSnapshot, catalog, item)
  if (picture) openLightbox(picture.src, picture.label)
},
```

Give `assembleFrontendDocument` or `buildFrontendDocument` the origin as `mediaOrigin` when it isn't the page's own, so the frame's content policy lets it load. When an item lands, is made again or is taken off, push the next snapshot: the view gets that turn alone in `history:delta`, under `amended`.
