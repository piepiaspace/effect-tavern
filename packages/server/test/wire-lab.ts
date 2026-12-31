// The bench of the full-chain tests (e2e-*.test.ts): a library on a file and its HTTP server, the real @ai-sdk drivers,
// and across the wire aimock in strict mode as all three vendors with an MCP server mounted beside them. No model is
// faked in memory. When a test ends, every request the mock received is held to wire-contract.ts, so a new test is
// checked without asking.
import assert from "node:assert/strict"
import { join } from "node:path"
import { LLMock, MCPMock } from "@copilotkit/aimock"
import { OBSERVE_TASK } from "@effect-tavern/runtime/src/agents/builtin.ts"
import type { ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type { AnyOp } from "@effect-tavern/runtime/src/catalog/op.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { Effect } from "effect"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { prepareBunSandbox } from "../src/sandbox-host.ts"
import { post, sse } from "./chat-driver.ts"
import { everyWork, withServer, withTempDir } from "./helpers.ts"
import { asked } from "./inspect-files.ts"
import { signatures, violations } from "./wire-contract.ts"

/** The three vendors as the library's connections; Claude's is one that checks a thinking block's whole prefix. */
export const PAIRS = {
  anthropic: { provider: "claude", model: "claude-opus-5-5" },
  "openai-compatible": { provider: "relay", model: "deepseek-chat" },
  gemini: { provider: "google", model: "gemini-2.5-flash" },
} as const satisfies Record<Format, { provider: string; model: string }>

const KEY = "e2e-key"
const formatOf = (path: string): Format | undefined =>
  path.includes("/messages")
    ? "anthropic"
    : path.includes("/chat/completions")
      ? "openai-compatible"
      : /:(?:streamG|g)enerateContent/.test(path)
        ? "gemini"
        : undefined

export interface Received {
  readonly format: Format
  readonly body: any
  readonly status: number
  /** Sweep's own, of the chat and not in it: its title, its record. */
  readonly beside: boolean
  /** Asked outside the conversation, in no line of requests that goes on: what is `beside` it, and what `alone` says is. */
  readonly alone: boolean
}
/** Which requests of a lab, by their body's text, are one-shots beside its conversation. */
type Alone = (raw: string) => boolean

const titling = (raw: string) => raw.includes(TITLE_TASK.slice(0, 24))
const observing = (raw: string) => raw.includes(OBSERVE_TASK.slice(0, 24))

export const withLab = (name: string, run: (lab: Lab) => Promise<void>, alone: Alone = () => false) =>
  withTempDir(`e2e-${name}-`, async (dir) => {
    const mock = new LLMock({
      port: 0,
      strict: true,
      journalBodyCapBytes: 0,
      policy: { requiredHeaders: "enforce" },
    })
    const mcp = new MCPMock()
    mock.mount("/mcp", mcp)
    // A chat's title is asked for beside its first turn, and its record after a long one, whatever the turns do.
    mock.on({ predicate: (_req, sent) => !!sent && titling(sent.raw) }, { content: "Untitled" })
    mock.on({ predicate: (_req, sent) => !!sent && observing(sent.raw) }, { content: '{"observation":""}' })
    await mock.start()
    const lab = labOf(dir, mock, mcp, alone)
    try {
      await run(lab)
      lab.check()
    } finally {
      await mock.stop()
    }
  })

export type Lab = ReturnType<typeof labOf>

const labOf = (dir: string, mock: LLMock, mcp: MCPMock, alone: Alone) => {
  const file = join(dir, "t.db")
  const received = (): Received[] =>
    mock.getRequests().flatMap((entry) => {
      const format = formatOf(entry.path)
      if (!format) return []
      const body = entry.requestBody ?? entry.body
      const raw = JSON.stringify(body)
      const beside = titling(raw) || observing(raw)
      return [{ format, body, status: entry.response.status, beside, alone: beside || alone(raw) }]
    })
  /** The conversation's own requests, in the order they arrived. */
  const turns = () => received().filter((r) => !r.beside)

  /** A library opened on the lab's file and served, then both closed: called again, the app starts cold. */
  const boot = async (
    ops: readonly AnyOp[] | undefined,
    use: (base: string, lib: ReturnType<typeof library>, data: ReturnType<typeof open>) => Promise<void>,
  ) => {
    const data = open(file)
    const lib = library({ data, ...(await prepareBunSandbox()), ...(ops && { chatOps: ops }) })
    try {
      if (!lib.providers.list().length) {
        const secret = lib.secrets.add({ name: "e2e", value: KEY })
        for (const [format, { provider, model }] of Object.entries(PAIRS))
          lib.providers.put({
            id: ProviderId.make(provider),
            name: provider,
            enabled: true,
            defaultFormat: format as Format,
            endpoints: { [format]: { url: mock.url } },
            secret: secret.id,
            // every vendor is sent its own past reasoning: Claude's is off until a player turns it on
            models: [{ id: ModelId.make(model), capabilities: { reasoningBack: true } }],
          })
        everyWork(lib.agents.set, { model: pair("anthropic") })
      }
      await withServer(lib, (base) => use(base, lib, data))
    } finally {
      await Effect.runPromise(lib.close)
      data.close()
    }
  }
  const check = () => {
    const all = received()
    const problems = all.flatMap((r, i) =>
      violations({ ...r, session: !r.alone }).map((v) => `request ${i} (${r.format}): ${v}`),
    )
    for (const r of all)
      for (const signature of signatures(r.body))
        for (const [i, other] of all.entries())
          if (other.format !== r.format && JSON.stringify(other.body).includes(signature))
            problems.push(`request ${i} (${other.format}) carries a ${r.format} signature`)
    assert.deepEqual([...new Set(problems)], [])
  }
  return {
    dir,
    file,
    mock,
    mcp,
    mcpUrl: () => `${mock.url}/mcp`,
    received,
    turns,
    check,
    boot,
    /** What Sweep writes down of a stretch, read off its request; unless a test says, nothing. */
    observe: (answer: (raw: string) => string | Promise<string>) =>
      mock.prependFixture({
        match: { predicate: (_req, sent) => !!sent && observing(sent.raw) },
        response: async (_req, sent) => ({ content: JSON.stringify({ observation: await answer(sent!.raw) }) }),
      }),
    /** `tavern inspect` on one of the lab's files, its one JSON value. */
    inspect: async (name: string, ...args: string[]) => (await asked(dir, name, ...args)).result,
  }
}

export const pair = (format: Format) => ({
  provider: ProviderId.make(PAIRS[format].provider),
  model: ModelId.make(PAIRS[format].model),
})

export const chatOf = async (base: string, id: number): Promise<ChatView> =>
  (await (await fetch(`${base}/chats/${id}`)).json()) as ChatView

/** A streaming post, its frames readable one by one. */
export const say = async (url: string, body: unknown) => sse(await post(`${url}?answers=1`, body))
