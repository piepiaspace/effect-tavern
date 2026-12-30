// The catalog's doors (catalog/codemode.ts, catalog/declarations.ts): search and inspect say how each operation is
// called and declare it cheaply enough to read before the first call; code.run's fault keeps what ran.
import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Schema } from "effect"
import { CapabilityError, CodeSandbox } from "../src/capabilities/env.ts"
import type { CallContext } from "../src/catalog/authorize.ts"
import { catalogDoors } from "../src/catalog/codemode.ts"
import { declare } from "../src/catalog/declarations.ts"
import { execute } from "../src/catalog/execute.ts"
import { catalog, ops } from "../src/catalog/registry.ts"
import type { Surface } from "../src/catalog/op.ts"
import { NodeId, ObjectId } from "../src/ids.ts"
import { opsFor } from "../src/catalog/surfaces.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "../support/sandbox.ts"

const owner: CallContext = { surface: "chat", authority: { kind: "owner" }, ports: {} }
/** The chat's operations as chat-tools.ts lends them: what Code Mode may reach, nothing that spends a model. */
const chatOps = opsFor(catalog, { surface: "codemode", within: ["conversation"] }).filter(
  (op) => !op.effects.spendsModel,
)
const door = (surface: "chat" | "mcp", name: string) =>
  catalogDoors(surface === "chat" ? chatOps : opsFor(catalog, { surface: "mcp" }), surface).find(
    (d) => d.name === name,
  )!
const sandbox = Effect.provideService(CodeSandbox, { preparePure: bunPreparePure, runCodeMode: bunRunCodeModeEffect })

interface Declared {
  readonly name: string
  readonly tool?: string
  readonly script?: string
  readonly input: string
  readonly output: string
  readonly example?: unknown
  readonly inputSchema?: unknown
}
interface Inspected {
  readonly operations: readonly Declared[]
  readonly types?: string
  readonly documents?: readonly string[]
  readonly $defs?: Record<string, unknown>
  readonly unknown?: readonly { readonly name: string; readonly nearest: readonly string[] }[]
}
const inspect = (input: unknown, surface: "chat" | "mcp" = "chat") =>
  Effect.map(execute(door(surface, "catalog.inspect"), input, owner), (d) => d.output as unknown as Inspected).pipe(
    sandbox,
  )

/** The type names a declaration uses outside string literals and comments. */
const namesIn = (ts: string) =>
  new Set(
    ts
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/\/\/.*$/gm, "")
      .match(/\b[A-Z]\w*/g) ?? [],
  )

describe("catalog doors", () => {
  it.effect("inspect declares what the transcripts inspected in a fraction of the JSON Schemas' size", () =>
    Effect.gen(function* () {
      // chat 71 asked for these twelve and got 152 KB; prompt.narrate alone was 87 KB and prompt.offstage 234 KB
      const twelve = [
        "docs.search",
        "docs.read",
        "cards.validate",
        "cards.read",
        "prompt.preview",
        "prompt.narrate",
        "config.read",
        "config.propose",
        "world.act",
        "world.patch",
        "world.holds",
        "world.story",
      ]
      const size = (v: unknown) => JSON.stringify(v, null, 2).length
      const all = yield* inspect({ names: twelve })
      expect(all.operations.map((o) => o.name)).toEqual(twelve)
      expect(size(all)).toBeLessThan(17_000)
      const narrateAlone = yield* inspect({ names: ["prompt.narrate"] })
      const offstageAlone = yield* inspect({ names: ["prompt.offstage"] })
      expect(offstageAlone.operations[0].input).toMatch(/recentProse.*Echo needs at least 3 nonempty scenes/)
      expect(size(narrateAlone)).toBeLessThan(3_000)
      expect(size(offstageAlone)).toBeLessThan(5_500)
      for (const noun of ["Card", "StateSpec", "Storybook", "Roles"]) {
        expect(all.documents!.filter((d) => d === noun)).toHaveLength(1)
        expect(all.types).not.toContain(`type ${noun} = `)
      }
      expect(all.types!.split("type Cond = ")).toHaveLength(2)
      const narrate = all.operations.find((o) => o.name === "prompt.narrate")!
      expect(narrate.input).toMatch(/^\s*card: Card;$/m)
      expect(narrate.input).toMatch(/^\s*input: TurnInput;$/m)
      expect(all.types).toMatch(
        /type TurnInput = \{\s+text: string;\s+note\?: string;\s+attachments\?: TextAttachment\[\];\s+refs\?: PromptRef\[\];/,
      )
      expect(narrate.input).not.toMatch(/^\s*state\?:/m)
      expect(narrate.example).toMatchObject({ input: { text: "I knock." } })
      expect(all.$defs).toBeUndefined()
    }),
  )

  it.effect("inspect answers per name: the known declared, the unknown with the nearest real names", () =>
    Effect.gen(function* () {
      const out = yield* inspect({ names: ["docs.search", "code.run", "docs_read", "host.world.act", "prompt.narate"] })
      expect(out.operations.map((o) => o.name)).toEqual(["docs.search", "code.run", "docs.read", "world.act"])
      expect(out.operations[1]).toMatchObject({ tool: "code_run", input: "{ script: string }" })
      expect(out.unknown).toEqual([
        { name: "prompt.narate", nearest: ["prompt.narrate", expect.any(String), expect.any(String)] },
      ])
      const none = yield* inspect({ names: ["narrate"] })
      expect(none.operations).toEqual([])
      expect(none.unknown![0].nearest).toContain("prompt.narrate")
    }),
  )

  it.effect("search and inspect name each operation the way this surface calls it", () =>
    Effect.gen(function* () {
      const found = (surface: "chat" | "mcp") =>
        Effect.map(
          execute(door(surface, "catalog.search"), { query: "", limit: 50 }, owner),
          (d) => new Map((d.output as unknown as { results: Declared[] }).results.map((r) => [r.name, r])),
        ).pipe(sandbox)
      const chat = yield* found("chat")
      expect(chat.get("docs.search")).toMatchObject({ tool: "docs_search", script: "host.docs.search" })
      expect(chat.get("prompt.narrate")).toMatchObject({ script: "host.prompt.narrate" })
      expect(chat.get("prompt.narrate")).not.toHaveProperty("tool")
      expect(chat.get("cards.draft")).toMatchObject({ tool: "cards_draft" })
      expect(chat.get("cards.draft")).not.toHaveProperty("script")
      expect(chat.get("cards.discard")).toMatchObject({ tool: "cards_discard" })
      expect(chat.get("cards.discard")).not.toHaveProperty("script")
      expect(chat.get("config.apply")).not.toHaveProperty("script")
      for (const r of chat.values()) expect(r.tool ?? r.script, r.name).toBeDefined()
      const mcp = yield* found("mcp")
      expect(mcp.get("docs.search")).toMatchObject({ tool: "docs.search", script: "host.docs.search" })
      expect(mcp.get("narrate")).toMatchObject({ tool: "narrate" })
      expect((yield* inspect({ names: ["docs_search"] }, "mcp")).operations[0]).toMatchObject({ tool: "docs.search" })
      // a door's description names the other doors as this surface lists them
      const described = catalogDoors(chatOps, "chat")
        .map((d) => d.description)
        .join("\n")
      expect(described).toContain("catalog_inspect")
      expect(described).toContain("code_run")
      expect(described).not.toMatch(/catalog\.inspect|code\.run|catalog\.search/)
      expect(
        catalogDoors(opsFor(catalog, { surface: "mcp" }))
          .map((d) => d.description)
          .join("\n"),
      ).toContain("catalog.inspect")
    }),
  )

  it.effect("JSON Schemas come only when asked, their shared definitions once under $defs", () =>
    Effect.gen(function* () {
      const out = yield* inspect({ names: ["prompt.narrate", "prompt.offstage", "world.holds"], schemas: true })
      const text = JSON.stringify(out)
      expect(Object.keys(out.$defs!)).toEqual(expect.arrayContaining(["Card", "Cond", "Hat"]))
      for (const ref of text.match(/#\/\$defs\/[^"]+/g) ?? []) expect(out.$defs, ref).toHaveProperty(ref.slice(8))
      expect(JSON.stringify(out.operations[2].inputSchema)).toContain('"when":{"$ref":"#/$defs/Cond"}')
      // the card's shape is written once, not once per operation or off-stage stage
      const schemas = JSON.stringify([out.$defs, out.operations.map((o) => o.inputSchema)])
      expect(schemas.split('"greetings":').length - 1).toBe(1)
    }),
  )

  it.effect("inspect expands requested documents and their dependencies exactly once", () =>
    Effect.gen(function* () {
      const out = yield* inspect({ names: ["Card", "Storybook", "Card"], schemas: true })
      expect(out.operations).toEqual([])
      expect(out.documents).toBeUndefined()
      expect(out.unknown).toBeUndefined()
      for (const name of ["Card", "Storybook", "Cond", "Pipeline", "LoreEntry"]) {
        expect(out.types!.split(`type ${name} = `), name).toHaveLength(2)
        expect(out.$defs).toHaveProperty(name)
      }
      for (const ref of JSON.stringify(out).match(/#\/\$defs\/[^"]+/g) ?? [])
        expect(out.$defs, ref).toHaveProperty(ref.slice(8))
      const mixed = yield* inspect({ names: ["prompt.narrate", "Hat", "TurnInput"] })
      expect(mixed.documents).toEqual(["Card", "Rows", "Roles"])
      expect(mixed.types).toContain("type HatEntry = ")
      expect(mixed.types!.split("type TurnInput = ")).toHaveLength(2)
    }),
  )

  it("every operation names only declared terms or inspectable documents, and its example runs", () => {
    const { signatures, types, documents } = declare(catalog)
    const declared = new Set([...types.matchAll(/^type (\w+) = /gm)].map((m) => m[1]))
    const used = namesIn([types, ...signatures.flatMap((s) => [s.input, s.output])].join("\n"))
    for (const name of used)
      expect(declared.has(name) || documents.includes(name) || name === "Record", name).toBe(true)
    for (const op of catalog)
      if (op.example !== undefined)
        expect(Schema.decodeUnknownExit(op.input as Schema.Codec<unknown>)(op.example), op.name).toSatisfy(
          Exit.isSuccess,
        )
  })

  it.effect("input errors name all missing fields and point to the affected declarations", () =>
    Effect.gen(function* () {
      const op = ops["prompt.narrate"]
      const hat = {
        deliver: "tool",
        toolChoice: "force",
        wrap: true,
        narrate: { tail: [{ role: "assistant", text: "「" }] },
      }
      const bad = yield* Effect.flip(execute(op, { ...op.example, hat }, owner))
      expect(bad.message).toContain('["hat"]["id"]')
      expect(bad.message).toContain('["hat"]["name"]')
      expect(bad.message).toContain('catalog.inspect({ names: ["Hat"] })')
      const empty = yield* Effect.flip(execute(op, {}, owner))
      expect(empty.message).toContain('catalog.inspect({ names: ["Card","TurnInput"] })')
      const plain = yield* Effect.flip(execute(ops["docs.search"], {}, owner))
      expect(plain.message).not.toContain("catalog.inspect")
    }),
  )

  it.effect("a script that throws on a host's refusal says which calls ran and how each ended", () =>
    Effect.gen(function* () {
      const script = `
        const hits = await host.docs.search({ query: "hat" })
        await host.world.holds({ when: { not: 42 } })
        return hits`
      const fault = yield* Effect.flip(execute(door("chat", "code.run"), { script }, owner).pipe(sandbox))
      expect(fault).toBeInstanceOf(CapabilityError)
      expect(fault.code).toBe("sandbox-fault")
      expect(fault.message).toContain("code.run: Error: rejected: world.holds:")
      expect(fault.message).toContain("calls: 1 docs.search ok, 2 world.holds error")
      expect(fault.message).toContain("try/catch")
      const caught = yield* execute(
        door("chat", "code.run"),
        {
          script: `try { await host.world.holds({ when: { not: 42 } }) } catch (e) { return { code: e.code, message: e.message.slice(0, 12) } }`,
        },
        owner,
      ).pipe(sandbox)
      // the refusal's code is a property, as a direct call's error has it: a script branches on it, never on prose
      expect(caught.output).toMatchObject({
        value: { code: "rejected", message: "world.holds:" },
        calls: [{ name: "world.holds", status: "error" }],
      })
    }),
  )

  it.effect("code.run can read and unroll only attachments lent by its conversation port", () =>
    Effect.gen(function* () {
      const body = JSON.stringify({ spec: "chara_card_v2", data: { name: "猫", first_mes: "你好" } })
      const hash = ObjectId.make("a".repeat(64))
      const scoped = {
        ...owner,
        ports: {
          attachments: {
            list: () =>
              Effect.succeed([
                {
                  hash,
                  name: "cat.json",
                  mediaType: "application/json",
                  bytes: body.length,
                  preview: body,
                  node: NodeId.make(0),
                  turn: 0,
                },
              ]),
            read: (asked: ObjectId) => Effect.succeed(asked === hash ? body : undefined),
          },
        },
      }
      const result = yield* execute(
        door("chat", "code.run"),
        {
          script: `const l = await host.attachments.list({}); const a = await host.attachments.read({ hash: "${hash}" }); const c = await host.cards.unroll({ hash: "${hash}", paths: ["/data/first_mes"] }); return { count: l.attachments.length, name: JSON.parse(a.text).data.name, text: c.blocks[0].text }`,
        },
        scoped,
      ).pipe(sandbox)
      expect(result.output).toMatchObject({ value: { count: 1, name: "猫", text: "你好" } })
    }),
  )

  it.effect("a role is run by the player's own programs alone: no surface a model calls from has it", () =>
    Effect.gen(function* () {
      const roles = ["agent.run", "prompt.agent"]
      const listed = (surface: Surface) =>
        opsFor(catalog, { surface })
          .map((op) => op.name)
          .filter((name) => roles.includes(name))
      expect(listed("http").sort()).toEqual(roles)
      expect(listed("sdk").sort()).toEqual(roles)
      const unseen = yield* inspect({ names: roles })
      expect(unseen.operations).toEqual([])
      expect(unseen.unknown!.map((u) => u.name)).toEqual(roles)
      const input = { agent: "builtin:sweep", work: "title", materials: { conversation: "x" } }
      const modelSurfaces = ["chat", "codemode", "mcp"] as const
      expect(modelSurfaces.flatMap(listed)).toEqual([])
      // nor does naming it reach it: the call itself is refused, even an owner's
      const named = modelSurfaces.flatMap((surface) =>
        catalog.filter((op) => roles.includes(op.name)).map((op) => ({ op, surface })),
      )
      const refused = yield* Effect.forEach(named, ({ op, surface }) =>
        Effect.flip(execute(op, input, { ...owner, surface }).pipe(sandbox)),
      )
      expect(refused.map((e) => [e.code, e.message])).toEqual(
        named.map(({ op, surface }) => ["denied", `${op.name}: it cannot be called through ${surface}`]),
      )
      const script = `return await host.agent.run(${JSON.stringify(input)})`
      const ran = yield* Effect.exit(execute(door("chat", "code.run"), { script }, owner).pipe(sandbox))
      expect(Exit.isFailure(ran)).toBe(true)
    }),
  )
})
