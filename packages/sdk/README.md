# @effect-tavern/sdk

Effect Tavern's capabilities as a library. Every call takes JSON and gives JSON back, and runs in one of two places. With `model` set to your own model, it runs in your process. With `tavern(url)`, it runs on a running `tavern serve`.

Each subpath has two faces:

- `@effect-tavern/sdk/polish` gives Promises and async iterables.
- `@effect-tavern/sdk/polish/effect` gives Effects and Streams.

## Level 1: one capability

Polish works in a browser with no story, no store and no Effect.

```ts
import { polish } from "@effect-tavern/sdk/polish"

const out = await polish({
  prose,
  pack,
  recentProse,
  model: { url: "https://api.example.com/v1", key, model: "gpt-5" },
})
```

A model is any OpenAI-compatible endpoint. Use `format: "anthropic"` or `format: "gemini"` for those wire formats, and `fetch` to supply your own fetch.

To run the same call on a tavern, pass `model: tavern("http://127.0.0.1:7777")`. A failure is a `CapabilityError` with a `code`:

- `model-fault`
- `no-model`
- `rejected`
- `sandbox-fault`
- `unreachable`
- and others

The other capabilities work the same way:

- `/narrate`: `narrate` and `narrateStream`
- `/record`: `record`, `theater`, `judgeTheaters` and `divert`
- `/context`: `lookup`, `compactHandoff` and `consolidateDream`
- `/world`: `act`, `patch`, `holds` and `story`

## Level 2: composed with no session

```ts
import { compileNarratePrompt } from "@effect-tavern/sdk/prompt"
import { createWorld } from "@effect-tavern/sdk/world"
import { createContextEngine, inMemoryContextPort } from "@effect-tavern/sdk/context"
import { createSandbox } from "@effect-tavern/sdk/sandbox"

const doc = compileNarratePrompt({ card, history, input: { text: "Knock." }, wire: { format: "anthropic" } })

const sandbox = await createSandbox(quickjsWasmBytes) // quickjs-wasi/quickjs.wasm, loaded by you
const world = await createWorld({ state: card.state, logic: card.logic, storybook: card.storybook, sandbox })
const next = world.act({ state: world.initial, action: { type: "rest" }, node: 1 })

const port = inMemoryContextPort(turns) // or its saved toJSON(), or your own MemoryStorePort
const memory = createContextEngine({ port, model })
await memory.consolidate(turns.at(-1).id)
```

Only `/sandbox` carries QuickJS. A card that has code needs a sandbox.

## Level 3: a whole story

```ts
import { createStorySession, createStoryStore } from "@effect-tavern/sdk/story"

const store = createStoryStore(saved) // in memory; toJSON() saves it
const session = await createStorySession({ card, model, store })
for await (const event of session.execute({ kind: "advance", input: { text: "Knock." } })) render(event)
```

Write the code that handles each event in place of `render`.

`execute` takes a story command:

- `advance`
- `greet`
- `swipe`
- `reword`
- `edit`
- `runStage`
- `skipStage`
- `checkout`
- and others

It yields what the command does, in order:

1. the run's id
2. its plan and stages
3. the prose as it is written
4. every node that lands

A failure is the last event. It is never thrown.

`stop(runId?)` stops a run, `timeline()` reads the story, and `previewAct(action)` shows the move `act` would make now, writing nothing (a view's `tavern.previewAct`). To use a story a tavern holds, call `createStorySession({ tavern: tavern(url), story: id })`.

A store has one holder at a time: never open two live sessions over one store. To keep a story somewhere else, implement `StoryStore` with the same rule.

## A card's views in your page

```ts
import { buildFrontendDocument, mountFrontendHost, snapshotAt } from "@effect-tavern/sdk/frontend"

const snapshot = snapshotAt({ view, node, compiledState, turn, latest: true, interactive: true, status, revision })
const host = mountFrontendHost(iframe, { viewId: view.id, initialSnapshot: snapshot, onRpc, onControl })
iframe.srcdoc = buildFrontendDocument({ view, snapshot })
host.pushSnapshot("update", next) // and pushDraft, pushStatus as the story moves
```

The host hands the frame its port, sends each view what changed since what it holds, runs its calls one at a time and passes its stop on at once. `/frontend` carries no model code and no sandbox.
