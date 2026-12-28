import { it } from "@effect/vitest"
import { Context, Effect } from "effect"
import assert from "node:assert/strict"
import { makeReadOutputTool } from "../src/agent-core/tool-policy.ts"
import { chatBodies } from "../src/attachment-cas.ts"
import { AuditRef, type AuditEntry } from "../src/catalog/authorize.ts"
import { chatAgentTools } from "../src/chat-agent-tools.ts"
import type { AgentResolution } from "../src/agent-core/types.ts"
import { ExternalMcpId, type ForeignTool } from "../src/external-mcp.ts"

const tools = () =>
  chatAgentTools({
    foreign: [],
    lease: "lease",
    format: "openai-compatible",
    changes: { announce: () => Effect.void },
    catalog: undefined,
    ops: [],
    grant: undefined,
    bodies: chatBodies([], new Map(), () => new Map()),
  })

const context = (toolCallId: string, resolution?: AgentResolution) => ({
  step: 0,
  toolCallId,
  signal: new AbortController().signal,
  onUpdate: () => {},
  finalizeReserve: false,
  ...(resolution && { resolution }),
})

const evaluate = async <A>(value: Effect.Effect<A, unknown> | Promise<A>): Promise<A> =>
  Effect.isEffect(value) ? Effect.runPromise(value) : value

it("ask_user plans suspension and consumes a validated answer on resume", async () => {
  const surface = await Effect.runPromise(tools())
  const ask = surface.ask_user
  assert.ok(ask?.executeAgent)
  const input = {
    items: [{ id: "tone", question: "Which tone?", options: [{ id: "warm", label: "Warm" }] }],
  }
  const suspended = await evaluate(ask.executeAgent(input, context("ask-1")))
  assert.equal(suspended.kind, "suspend")
  if (suspended.kind !== "suspend") return
  assert.deepEqual(suspended.question, { kind: "choice", toolCallId: "ask-1", items: input.items })
  const completed = await evaluate(
    ask.executeAgent(
      input,
      context("ask-1", {
        toolCallId: "ask-1",
        answered: true,
        answer: { kind: "choice", answers: { tone: { selected: ["warm"] } } },
      }),
    ),
  )
  assert.deepEqual(completed, {
    kind: "result",
    result: { ok: true, value: { kind: "choice", answers: { tone: { selected: ["warm"] } } } },
  })
})

it("read_output is owned solely by AgentCore's ToolResultPolicy CAS surface", async () => {
  const surface = await Effect.runPromise(tools())
  assert.equal(surface.read_output, undefined)
  const read = makeReadOutputTool({
    put: () => Effect.succeed("0".repeat(64)),
    read: () => Effect.succeed(undefined),
  })
  assert.equal(typeof read.execute, "function")
  const output = await evaluate(read.execute({ hash: "000000000000000000000000" }, context("read-1")))
  assert.deepEqual(output, {
    ok: false,
    code: "not_found",
    message: "No output or attachment is kept under 000000000000000000000000.",
  })
})

it("external tools in chat record audit entries on both completion and failure", async () => {
  const entries: AuditEntry[] = []
  let failNext = false
  const foreign: ForeignTool = {
    wire: "mcp__lab__ping",
    configRevision: "rev-1",
    server: { id: ExternalMcpId.make("lab"), name: "Lab" },
    tool: { name: "ping", inputSchema: { type: "object" } },
    call: () =>
      failNext
        ? Effect.fail({ code: "upstream", message: "timed out" })
        : Effect.succeed({ value: { pong: true }, mediaHashes: [] }),
  }
  const services = Context.make(AuditRef, {
    record: (entry) =>
      Effect.sync(() => {
        entries.push(entry)
      }),
  })
  const surface = await Effect.runPromise(
    chatAgentTools({
      foreign: [foreign],
      lease: "lease",
      format: "openai-compatible",
      changes: { announce: () => Effect.void },
      catalog: { ops: [], author: () => undefined as never, ports: {}, services: services as Context.Context<unknown> },
      ops: [],
      grant: undefined,
      bodies: chatBodies([], new Map(), () => new Map()),
    }),
  )
  const ping = surface.mcp__lab__ping
  assert.ok(ping)
  const ok = await evaluate(ping.execute({}, context("ext-ok")))
  assert.equal(ok.ok, true)
  failNext = true
  const bad = await evaluate(ping.execute({}, context("ext-fail")))
  assert.equal(bad.ok, false)
  assert.deepEqual(
    entries.map(({ op, surface: s, verdict, status, code, callId }) => ({
      op,
      surface: s,
      verdict,
      status,
      code,
      callId,
    })),
    [
      {
        op: "catalog.external.mcp__lab__ping",
        surface: "chat",
        verdict: "allow",
        status: "completed",
        code: undefined,
        callId: "ext-ok",
      },
      {
        op: "catalog.external.mcp__lab__ping",
        surface: "chat",
        verdict: "allow",
        status: "failed",
        code: "upstream",
        callId: "ext-fail",
      },
    ],
  )
})
