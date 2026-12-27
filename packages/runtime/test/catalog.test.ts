// The catalog (catalog/): one list of operations, every surface derived from it, every call through one guard.
import { describe, expect, it } from "@effect/vitest"
import type { LoopTool, ToolContext } from "@effect-tavern/provider/src/tools.ts"
import { Effect, Exit, Fiber, Ref, Schema } from "effect"

const runTool = (tool: LoopTool, input: unknown, context: ToolContext) => {
  const out = tool.execute(input, context)
  return Effect.isEffect(out) ? out : Effect.promise(() => out)
}
import { CapabilityError } from "../src/capabilities/env.ts"
import type { ScopePreset } from "../src/catalog/authorize.ts"
import {
  AuditRef,
  SCOPES,
  verdictFor,
  type ApprovalRequest,
  type AuditEntry,
  type CallContext,
} from "../src/catalog/authorize.ts"
import { execute } from "../src/catalog/execute.ts"
import { defineOp, opNameOfWire, wireToolName, type SideEffectProfile } from "../src/catalog/op.ts"
import { catalog, ops } from "../src/catalog/registry.ts"
import {
  codeModeTools,
  jsonSchemaOf,
  loopTools,
  mcpAnnotations,
  mcpCallResult,
  mcpTool,
  opsFor,
  toolInputSchema,
  webMcpTool,
} from "../src/catalog/surfaces.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"

const owner: CallContext = { surface: "http", authority: { kind: "owner" }, ports: {} }
const scoped = (scope: Effect.Effect<ScopePreset>, surface: CallContext["surface"] = "chat"): CallContext => ({
  surface,
  authority: { kind: "scope", scope },
  ports: {},
})

/** An operation with a given profile that counts its runs. */
const probe = (effects: SideEffectProfile, runs: { n: number }) =>
  defineOp({
    name: "cards.probe",
    title: "Probe",
    description: "counts",
    input: Schema.Struct({ n: Schema.Int }),
    output: Schema.Struct({ doubled: Schema.Int }),
    effects,
    tier: "direct",
    run: ({ n }) => Effect.sync(() => ((runs.n += 1), { doubled: n * 2 })),
  })

const audited = <A, E>(eff: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const log: AuditEntry[] = []
    const exit = yield* eff.pipe(
      Effect.provideService(AuditRef, { record: (e) => Effect.sync(() => void log.push(e)) }),
      Effect.exit,
    )
    return { exit, log }
  })

describe("the registry", () => {
  it("names each operation once, in dotted lowerCamel, none a prefix of another (Code Mode's namespaces)", () => {
    const names = catalog.map((op) => op.name)
    expect(new Set(names).size).toBe(names.length)
    for (const name of names) {
      expect(name).toMatch(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/)
      expect(names.some((n) => n.startsWith(`${name}.`))).toBe(false)
      expect(opNameOfWire(wireToolName(name))).toBe(name)
      expect(wireToolName(name)).toMatch(/^[a-zA-Z0-9_-]{1,64}$/) // OpenAI's and Anthropic's tool names
    }
  })

  it("gives every operation an object-rooted input and an output, both as JSON Schema", () => {
    for (const op of catalog) {
      const input = toolInputSchema(op)
      expect(input["type"], op.name).toBe("object")
      for (const ref of JSON.stringify(input).match(/#\/\$defs\/[^"]+/g) ?? [])
        expect(input["$defs"], op.name).toHaveProperty(ref.slice(8))
      expect(typeof jsonSchemaOf(op.output), op.name).toBe("object")
      expect(op.description.length, op.name).toBeGreaterThan(20)
    }
  })

  it("keeps the #348 capabilities and the new groups in one list", () => {
    expect(Object.keys(ops)).toEqual(expect.arrayContaining(["world.act", "narrate", "polish", "docs.search"]))
    expect(ops["diagnostics.incident"].binding).toBe("incident")
  })
})

describe("the surfaces", () => {
  it("offers a conversation the direct operations, MCP all but Code Mode's own, a bound one only within its binding", () => {
    const chat = opsFor(catalog, { surface: "chat", within: ["conversation"] }).map((op) => op.name)
    expect(chat).toEqual(expect.arrayContaining(["docs.search", "docs.read", "docs.list"]))
    expect(chat).not.toContain("diagnostics.incident")
    expect(chat).toEqual(expect.arrayContaining(["attachments.list", "attachments.read"]))
    const bound = opsFor(catalog, { surface: "chat", within: ["conversation", "incident"] }).map((op) => op.name)
    expect(bound.filter((name) => !chat.includes(name))).toEqual(["diagnostics.incident", "diagnostics.messages"])
    expect(opsFor(catalog, { surface: "mcp" }).map((op) => op.name)).toContain("narrate")
    // no conversation there, so nothing of one is offered: an attachment read could only answer that it is unavailable
    for (const surface of ["mcp", "http"] as const)
      expect(opsFor(catalog, { surface }).filter((op) => op.binding)).toEqual([])
  })

  it("annotates an MCP tool from its profile, every hint stated", () => {
    expect(mcpAnnotations({ title: "t", effects: {} })).toEqual({
      title: "t",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(mcpAnnotations({ title: "t", effects: { spendsModel: true } }).openWorldHint).toBe(true)
    expect(mcpAnnotations({ title: "t", effects: { mutatesAsset: true, idempotent: true } })).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
    })
    expect(mcpAnnotations({ title: "t", effects: { mutatesAsset: true } })).toMatchObject({
      destructiveHint: false,
      idempotentHint: false,
    })
    const tool = mcpTool(ops["docs.search"])
    expect(tool).toMatchObject({ name: "docs.search", title: "Search the manual" })
    expect(tool.inputSchema).toMatchObject({ type: "object", required: ["query"] })
    expect(webMcpTool(ops["docs.search"]).annotations).toEqual({ readOnlyHint: true })
  })

  it("frames an outcome as an MCP result: structured content with its text, or a tool error the model reads", () => {
    expect(mcpCallResult({ output: { a: 1 } })).toEqual({
      content: [{ type: "text", text: '{"a":1}' }],
      structuredContent: { a: 1 },
      isError: false,
    })
    const failed = mcpCallResult(
      new CapabilityError({ capability: "polish", code: "model-fault", message: "401 for sk-abcdefghijklmnop" }),
    )
    expect(failed.isError).toBe(true)
    expect(failed.content[0].text).toBe("model-fault: 401 for sk-****")
  })

  it.effect("keeps recursive world tools callable on Chat Completions and Gemini without weakening their decoder", () =>
    Effect.gen(function* () {
      const world = [ops["world.act"], ops["world.holds"], ops["world.story"]]
      const context = { authority: owner.authority, ports: {} }
      const tools = yield* loopTools(world, context, "openai-compatible")
      const gemini = yield* loopTools(world, context, "gemini")
      const native = yield* loopTools(world, context, "anthropic")
      for (const op of world) {
        const name = wireToolName(op.name)
        const schema = (tool: (typeof tools)[string]) => (tool.inputSchema as { jsonSchema: unknown }).jsonSchema
        expect(JSON.stringify(schema(tools[name]))).not.toContain("$ref")
        expect(schema(gemini[name])).toEqual(schema(tools[name]))
        expect(schema(native[name])).toEqual(mcpTool(op).inputSchema)
        expect(schema(native[name])).toEqual(webMcpTool(op).inputSchema)
        const text = JSON.stringify(schema(native[name]))
        expect(text).not.toMatch(/Infinity|NaN|9007199254740991|"additionalProperties":true/)
        expect(text).toContain("A StateSpec")
        if (op.name === "world.holds") {
          expect(text).toContain("#/$defs/Cond")
          expect(JSON.stringify(schema(gemini[name]))).toContain(
            '"type":"object","description":"Repeat the enclosing schema here.',
          )
        } else {
          expect(text).toContain("A Storybook")
          expect(text).not.toContain("$defs")
        }
      }
      const result = yield* runTool(
        tools.world_holds,
        { state: {}, when: { all: [{ not: 42 }] } },
        {
          step: 0,
          maxSteps: 2,
          signal: new AbortController().signal,
          toolCallId: "invalid",
        },
      )
      expect(result).toMatchObject({ ok: false, code: "rejected" })
      const invalidDocument = yield* runTool(
        tools.world_story,
        { storybook: { knots: "invalid" } },
        { step: 0, maxSteps: 2, signal: new AbortController().signal, toolCallId: "invalid-document" },
      )
      expect(invalidDocument).toMatchObject({ ok: false, code: "rejected", message: expect.stringContaining("knots") })
      const checkState = (state: Schema.Json) =>
        runTool(
          tools.world_holds,
          {
            stateSpec: {
              schema: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] },
              initial: { n: 2 },
            },
            state,
            when: { all: [{ path: "n", is: 2 }, { not: { path: "n", is: 3 } }] },
          },
          { step: 0, maxSteps: 2, signal: new AbortController().signal, toolCallId: "state" },
        )
      const serialized = yield* checkState('{"n":2}')
      const direct = yield* checkState({ n: 2 })
      expect(serialized).toMatchObject({ ok: false, code: "rejected" })
      expect(direct).toMatchObject({ ok: true, value: { holds: true } })
    }),
  )

  it.effect("hands the tool loop provider-safe tools that decode, guard, run and encode, and never fail", () =>
    Effect.gen(function* () {
      const runs = { n: 0 }
      const op = probe({}, runs)
      const tools = yield* loopTools<never>(
        [op, { ...probe({ mutatesAsset: true }, runs), name: "cards.write" }],
        {
          authority: { kind: "scope", scope: Effect.succeed("readonly") },
          ports: {},
        },
        "openai-compatible",
      )
      expect(Object.keys(tools)).toEqual(["cards_probe", "cards_write"])
      const context = { step: 0, maxSteps: 1, signal: new AbortController().signal }
      const good = yield* runTool(tools["cards_probe"], { n: 2 }, { ...context, toolCallId: "t1" })
      expect(good).toEqual({ ok: true, value: { doubled: 4 } })
      const bad = yield* runTool(tools["cards_probe"], { n: "x" }, { ...context, toolCallId: "t2" })
      expect(bad).toMatchObject({ ok: false, code: "rejected" })
      // the scope refuses a write: a result coded denied, which the loop keeps as a denied call
      const refused = yield* runTool(tools["cards_write"], { n: 1 }, { ...context, toolCallId: "t3" })
      expect(refused).toMatchObject({ ok: false, code: "denied" })
      expect(runs.n).toBe(1)
    }),
  )

  it.effect("bridges a Code Mode script's host calls through the same guard", () =>
    Effect.gen(function* () {
      const runs = { n: 0 }
      const tools = yield* codeModeTools<never>(
        [probe({}, runs), { ...probe({ spendsModel: true }, runs), name: "polish.x" }],
        {
          authority: { kind: "scope", scope: Effect.succeed("readonly") },
          ports: {},
        },
      )
      const ran = yield* bunRunCodeModeEffect(
        `const a = await host.cards.probe({ n: 21 }); let b; try { await host.polish.x({ n: 1 }) } catch (e) { b = { code: e.code, message: e.message } } return { a, b }`,
        tools,
        new AbortController().signal,
        { launcher: "inline" },
      )
      // an ask in the sandbox is a deny: the VM never waits on a person
      expect(ran.value).toMatchObject({
        a: { doubled: 42 },
        b: { code: "denied", message: expect.stringMatching(/^polish\.x: it asks a model/) },
      })
      expect(runs.n).toBe(1)
    }),
  )
})

describe("the guard", () => {
  it("weighs a profile under each scope by its strictest side effect", () => {
    expect(verdictFor({}, "readonly")).toEqual({ verdict: "allow" })
    expect(verdictFor({ spendsModel: true }, "readonly")).toEqual({ verdict: "ask", because: "spendsModel" })
    expect(verdictFor({ spendsModel: true }, "workspace")).toEqual({ verdict: "allow" })
    expect(verdictFor({ spendsModel: true, mutatesAsset: true }, "readonly")).toEqual({
      verdict: "deny",
      because: "mutatesAsset",
    })
    expect(verdictFor({ mutatesAsset: true }, "admin")).toEqual({ verdict: "allow" })
    expect(verdictFor({ mutatesAsset: true }, "workspace")).toEqual({ verdict: "ask", because: "mutatesAsset" })
    for (const scope of Object.keys(SCOPES) as ScopePreset[]) expect(verdictFor({}, scope).verdict).toBe("allow")
  })

  it.effect("lets the owner through, audited", () =>
    Effect.gen(function* () {
      const { exit, log } = yield* audited(execute(probe({ mutatesAsset: true }, { n: 0 }), { n: 1 }, owner))
      expect(Exit.isSuccess(exit) && exit.value).toEqual({ output: { doubled: 2 } })
      expect(log).toMatchObject([{ op: "cards.probe", surface: "http", verdict: "allow", status: "completed" }])
    }),
  )

  it.effect("denies what the scope refuses, before running it", () =>
    Effect.gen(function* () {
      const runs = { n: 0 }
      const { exit, log } = yield* audited(
        execute(probe({ mutatesAsset: true }, runs), { n: 1 }, scoped(Effect.succeed("readonly"))),
      )
      expect(exit).toMatchObject({ _tag: "Failure" })
      expect(String(exit)).toContain("it changes settings, which the readonly scope does not allow")
      expect(runs.n).toBe(0)
      expect(log).toMatchObject([{ verdict: "deny", scope: "readonly", status: "denied", code: "denied" }])
    }),
  )

  it.effect("asks through the approval seam, and with no one there to answer, fails closed", () =>
    Effect.gen(function* () {
      const runs = { n: 0 }
      const op = probe({ spendsModel: true }, runs)
      const closed = yield* audited(execute(op, { n: 1 }, scoped(Effect.succeed("readonly"))))
      expect(String(closed.exit)).toContain("declined: no one is there to approve it")
      expect(closed.log).toMatchObject([{ verdict: "ask", approved: false, status: "denied" }])
      const asked: ApprovalRequest[] = []
      const approved = yield* audited(
        execute(
          op,
          { n: 3 },
          {
            ...scoped(Effect.succeed("readonly")),
            callId: "c1",
            approvals: { request: (r) => Effect.sync(() => (asked.push(r), { approved: true as const })) },
          },
        ),
      )
      expect(Exit.isSuccess(approved.exit)).toBe(true)
      expect(asked).toMatchObject([{ op: "cards.probe", because: "spendsModel", input: { n: 3 }, callId: "c1" }])
      expect(approved.log).toMatchObject([{ verdict: "ask", approved: true, status: "completed", callId: "c1" }])
      expect(runs.n).toBe(1)
    }),
  )

  it.effect(
    "reads the scope at every call: one lowered mid-run binds the next call, and one lowered while asking",
    () =>
      Effect.gen(function* () {
        const scope = yield* Ref.make<ScopePreset>("workspace")
        const runs = { n: 0 }
        const op = probe({ spendsModel: true }, runs)
        const call = scoped(Ref.get(scope))
        const first = yield* Effect.exit(execute(op, { n: 1 }, call))
        expect(Exit.isSuccess(first)).toBe(true)
        yield* Ref.set(scope, "readonly")
        // now it asks; the player answers yes: it runs
        const yes = { request: () => Effect.succeed({ approved: true as const }) }
        const asked = yield* Effect.exit(execute(op, { n: 1 }, { ...call, approvals: yes }))
        expect(Exit.isSuccess(asked)).toBe(true)
        // a write: workspace asks; while the person is asked the scope drops to readonly, which denies writes
        const write = probe({ mutatesAsset: true }, runs)
        yield* Ref.set(scope, "workspace")
        const lowering = { request: () => Effect.as(Ref.set(scope, "readonly"), { approved: true as const }) }
        const late = yield* Effect.exit(execute(write, { n: 1 }, { ...call, approvals: lowering }))
        expect(String(late)).toContain("which the readonly scope no longer allows")
        expect(runs.n).toBe(2)
      }),
  )

  it.effect("audits an interrupted call as aborted", () =>
    Effect.gen(function* () {
      const log: AuditEntry[] = []
      const slow = defineOp({
        name: "cards.slow",
        title: "Slow",
        description: "never answers",
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        effects: {},
        tier: "direct",
        run: () => Effect.never,
      })
      const fiber = yield* execute(slow, {}, owner).pipe(
        Effect.provideService(AuditRef, { record: (e) => Effect.sync(() => void log.push(e)) }),
        Effect.forkChild,
      )
      yield* Effect.yieldNow
      yield* Fiber.interrupt(fiber)
      expect(log).toMatchObject([{ op: "cards.slow", status: "aborted" }])
    }),
  )

  it.effect("refuses an input that is not the operation's own, naming the operation", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(execute(probe({}, { n: 0 }), { n: 1, extra: true }, owner))
      expect(String(exit)).toContain("cards.probe: ")
    }),
  )
})
