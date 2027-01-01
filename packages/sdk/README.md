# @effect-tavern/sdk

Effect Tavern's turn capabilities, branching story sessions, and sandboxed view host as a standalone library. Every call takes plain JSON and returns plain JSON, running either in your own process/browser or against a running `tavern` server.

## Install

```sh
npm install @effect-tavern/sdk effect
```

- Every capability subpath exports Promises and async iterables by default—**no Effect knowledge required**. Append `/effect` (for example `@effect-tavern/sdk/polish/effect`) for native Effects and Streams.
- `quickjs-wasi` is optional and only needed when you load `quickjs-wasi/quickjs.wasm` into `@effect-tavern/sdk/sandbox` to run `card.logic` or Code Mode.

## Quick example

Deterministic world checks run with no API key, no server, and no story session:

```ts
import { holds } from "@effect-tavern/sdk/world"

const stateSpec = {
  schema: { type: "object", properties: { hp: { type: "integer", minimum: 0 } }, required: ["hp"] },
  initial: { hp: 3 },
}

const result = holds({
  stateSpec,
  state: { hp: 0 },
  when: { path: "state.hp", op: "lte", value: 0 },
})

console.log(result) // { holds: true }
```

## Subpaths

| Subpath                       | Default face (Promise / sync)                                              | Purpose                                                                 |
| ----------------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `@effect-tavern/sdk`          | `tavern`, `CapabilityError`                                                | Remote server handle and shared error type                              |
| `@effect-tavern/sdk/world`    | `act`, `patch`, `holds`, `story`, `createWorld`                            | Deterministic state, logic, and storybook engine                        |
| `@effect-tavern/sdk/context`  | `lookup`, `consolidateDream`, `createContextEngine`, `inMemoryContextPort` | Retrieval, chronicle/notes consolidation, and memory port               |
| `@effect-tavern/sdk/prompt`   | `compileNarratePrompt`, `compileOffstagePrompt`                            | Head-and-tail prompt compilation and window cutting                     |
| `@effect-tavern/sdk/narrate`  | `narrate`, `narrateStream`                                                 | Prose generation (one-shot or streaming)                                |
| `@effect-tavern/sdk/polish`   | `polish`                                                                   | Dialogue-safe lexicon and semantic prose polishing                      |
| `@effect-tavern/sdk/record`   | `record`, `theater`, `judgeTheaters`, `divert`                             | State settlement, theaters, and storybook diverts                       |
| `@effect-tavern/sdk/agent`    | `runAgent`, `streamAgent`, `compileAgentPrompt`, `agentTool`               | Run one role work standalone with optional tools                        |
| `@effect-tavern/sdk/story`    | `createStorySession`, `createStoryStore`                                   | Full branching story session and persistence                            |
| `@effect-tavern/sdk/frontend` | `buildFrontendDocument`, `mountFrontendHost`, `snapshotAt`, `RpcRefused`   | Sandboxed iframe host for card views (`/frontend/host` omits `sucrase`) |
| `@effect-tavern/sdk/sandbox`  | `createSandbox`                                                            | QuickJS-WASI sandbox for `card.logic` and Code Mode                     |

Append `/effect` to capability subpaths for Effect / Stream variants.

## Embedded vs. remote

- **Embedded (in-process or browser)**: pass `model: { url, key, model }` (OpenAI-compatible by default; set `format: "anthropic"` or `"gemini"`, or supply a custom `fetch`). Keys stay in your process or browser proxy.
- **Remote (`tavern start`)**: pass `model: tavern("http://127.0.0.1:7777")` to delegate calls to a running `tavern` server using its configured providers and routing, without sending API keys.
- **Browser origin boundary**: arbitrary cross-origin web pages receive `403` from a running `tavern` server's origin gate so untrusted sites cannot spend your model quota; remote calls work from Node, Bun, CLI scripts, trusted backends, or same-origin pages.

## Documentation & License

- Full SDK guide: **[English](https://tavern.piepia.space/reference/sdk/)** · **[简体中文](https://tavern.piepia.space/zh/reference/sdk/)**
- License: **[MPL-2.0](LICENSE)**
