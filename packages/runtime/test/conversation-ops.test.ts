import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { CodeSandbox } from "../src/capabilities/env.ts"
import { catalogDoors } from "../src/catalog/codemode.ts"
import {
  conversationReadOp,
  conversationSearchOp,
  MAX_CONVERSATION_OUTPUT_BYTES,
} from "../src/catalog/conversations.ts"
import { execute } from "../src/catalog/execute.ts"
import type { CallContext } from "../src/catalog/authorize.ts"
import type { ConversationPort, ConversationSearchScopePort } from "../src/catalog/op.ts"
import { catalog } from "../src/catalog/registry.ts"
import { opsFor } from "../src/catalog/surfaces.ts"
import { utf8Bytes } from "../src/context-engine/evidence.ts"
import { NodeId, StoryId } from "../src/ids.ts"
import { bunRunCodeModeEffect } from "../support/sandbox.ts"

const chatA = StoryId.make(10)
const chatB = StoryId.make(20)

const ctxWith = (
  conversations: ConversationPort | undefined,
  extra?: Partial<Pick<CallContext, "conversation" | "conversationAnchor">>,
): CallContext => ({
  surface: "chat",
  authority: { kind: "owner" },
  ports: conversations ? { conversations } : {},
  ...extra,
})

describe("conversation.search and conversation.read", () => {
  it.effect("defaults scope to workspace excluding current conversation and routes self to conversationAnchor", () =>
    Effect.gen(function* () {
      const scopes: ConversationSearchScopePort[] = []
      const port: ConversationPort = {
        search: ({ scope }) => {
          scopes.push(scope)
          return Effect.succeed({
            hits: [
              {
                conversation: chatA,
                title: "Workshop",
                node: NodeId.make(2),
                turn: 2,
                role: "user",
                snippet: "keep the amber lantern",
              },
            ],
            hasMore: false,
          })
        },
        read: () => Effect.succeed(undefined),
      }
      const ctx = ctxWith(port, { conversation: chatB, conversationAnchor: NodeId.make(5) })

      const workspace = yield* execute(conversationSearchOp, { query: "lantern" }, ctx)
      expect(scopes[0]).toEqual({ kind: "workspace", exclude: chatB })
      expect((workspace.output as { hits: unknown[] }).hits).toHaveLength(1)

      yield* execute(conversationSearchOp, { query: "lantern", scope: "self" }, ctx)
      expect(scopes[1]).toEqual({ kind: "branch", conversation: chatB, anchor: NodeId.make(5) })

      yield* execute(conversationSearchOp, { query: "lantern", scope: { conversation: chatB } }, ctx)
      expect(scopes[2]).toEqual({ kind: "branch", conversation: chatB, anchor: NodeId.make(5) })

      yield* execute(conversationSearchOp, { query: "lantern", scope: { conversation: chatA } }, ctx)
      expect(scopes[3]).toEqual({ kind: "conversation", conversation: chatA })
    }),
  )

  it.effect("rejects inaccessible conversations/nodes and reports unavailable without a port", () =>
    Effect.gen(function* () {
      const noPort = yield* Effect.flip(execute(conversationSearchOp, { query: "hello" }, ctxWith(undefined)))
      expect(noPort.code).toBe("unavailable")

      const emptyPort: ConversationPort = {
        search: () => Effect.succeed(undefined),
        read: () => Effect.succeed(undefined),
      }
      const noSelf = yield* Effect.flip(
        execute(conversationSearchOp, { query: "hello", scope: "self" }, ctxWith(emptyPort)),
      )
      expect(noSelf.code).toBe("unavailable")

      const deniedSearch = yield* Effect.flip(
        execute(conversationSearchOp, { query: "hello", scope: { conversation: chatA } }, ctxWith(emptyPort)),
      )
      expect(deniedSearch.code).toBe("rejected")

      const deniedRead = yield* Effect.flip(
        execute(conversationReadOp, { conversation: chatA, around: NodeId.make(99) }, ctxWith(emptyPort)),
      )
      expect(deniedRead.code).toBe("rejected")
    }),
  )

  it.effect("strictly caps serialized JSON output at <= 12 KiB for huge search hits and huge read windows", () =>
    Effect.gen(function* () {
      const hugeText = "中文测试🚀".repeat(4_000)
      const port: ConversationPort = {
        search: () =>
          Effect.succeed({
            hits: Array.from({ length: 20 }, (_, i) => ({
              conversation: StoryId.make(i + 1),
              title: `超长标题-${"甲乙丙丁".repeat(80)}`,
              node: NodeId.make(i + 1),
              turn: i + 1,
              role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
              snippet: `命中片段-${i}-${"内容测试".repeat(300)}`,
            })),
            hasMore: false,
          }),
        read: ({ conversation, around }) =>
          Effect.succeed({
            conversation,
            title: `超长标题-${"甲乙丙丁".repeat(80)}`,
            around,
            turns:
              around === NodeId.make(1)
                ? [{ node: NodeId.make(1), turn: 1, user: hugeText, assistant: hugeText }]
                : Array.from({ length: 15 }, (_, i) => ({
                    node: NodeId.make(i + 1),
                    turn: i + 1,
                    user: `turn-${i + 1}-user-${"u".repeat(1_200)}`,
                    assistant: `turn-${i + 1}-assistant-${"a".repeat(1_200)}`,
                  })),
            truncated: false,
          }),
      }
      const ctx = ctxWith(port, { conversation: chatB, conversationAnchor: NodeId.make(10) })

      const searched = yield* execute(conversationSearchOp, { query: "测试", limit: 20 }, ctx)
      const searchBytes = utf8Bytes(JSON.stringify(searched.output))
      expect(searchBytes).toBeLessThanOrEqual(MAX_CONVERSATION_OUTPUT_BYTES)
      expect(searchBytes).toBeLessThan(16 * 1024)
      expect((searched.output as { truncated: boolean; hasMore: boolean }).truncated).toBe(true)
      expect((searched.output as { truncated: boolean; hasMore: boolean }).hasMore).toBe(true)

      const singleHuge = yield* execute(conversationReadOp, { conversation: chatA, around: NodeId.make(1) }, ctx)
      const singleBytes = utf8Bytes(JSON.stringify(singleHuge.output))
      expect(singleBytes).toBeLessThanOrEqual(MAX_CONVERSATION_OUTPUT_BYTES)
      expect(singleBytes).toBeLessThan(16 * 1024)
      const singleOut = singleHuge.output as { turns: { node: number; truncated?: boolean }[]; truncated: boolean }
      expect(singleOut.truncated).toBe(true)
      expect(singleOut.turns).toHaveLength(1)
      expect(singleOut.turns[0].node).toBe(1)
      expect(singleOut.turns[0].truncated).toBe(true)

      const manyTurns = yield* execute(
        conversationReadOp,
        { conversation: chatA, around: NodeId.make(8), before: 7, after: 7 },
        ctx,
      )
      const manyBytes = utf8Bytes(JSON.stringify(manyTurns.output))
      expect(manyBytes).toBeLessThanOrEqual(MAX_CONVERSATION_OUTPUT_BYTES)
      expect(manyBytes).toBeLessThan(16 * 1024)
      const manyOut = manyTurns.output as { turns: { node: number }[]; truncated: boolean }
      expect(manyOut.truncated).toBe(true)
      expect(manyOut.turns.some((t) => t.node === 8)).toBe(true)
      const nodes = manyOut.turns.map((t) => t.node)
      expect(nodes).toEqual([...nodes].sort((a, b) => a - b))
    }),
  )

  it.effect("exposes conversation.search and conversation.read through catalog discovery and QuickJS code.run", () =>
    Effect.gen(function* () {
      const chatOps = opsFor(catalog, { surface: "chat", within: ["conversation"] })
      const [searchDoor, inspectDoor, runDoor] = catalogDoors(chatOps, "chat")
      const port: ConversationPort = {
        search: () =>
          Effect.succeed({
            hits: [
              {
                conversation: chatA,
                title: "Design Notes",
                node: NodeId.make(3),
                turn: 3,
                role: "assistant",
                snippet: "keep the ending ambiguous",
              },
            ],
            hasMore: false,
          }),
        read: ({ conversation, around }) =>
          Effect.succeed({
            conversation,
            title: "Design Notes",
            around,
            turns: [{ node: around, turn: 3, user: "What about the ending?", assistant: "Keep it ambiguous." }],
            truncated: false,
          }),
      }
      const ctx = ctxWith(port, { conversation: chatB, conversationAnchor: NodeId.make(1) })

      const found = yield* execute(searchDoor, { query: "conversation" }, ctx)
      const results = (found.output as { results: { name: string; tool?: string; script?: string }[] }).results
      expect(results).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "conversation.search",
            tool: "conversation_search",
            script: "host.conversation.search",
          }),
          expect.objectContaining({
            name: "conversation.read",
            tool: "conversation_read",
            script: "host.conversation.read",
          }),
        ]),
      )

      const inspected = yield* execute(inspectDoor, { names: ["conversation.search", "conversation.read"] }, ctx)
      const ops = (inspected.output as { operations: { name: string; input: string; output: string }[] }).operations
      expect(ops.map((o) => o.name)).toEqual(["conversation.search", "conversation.read"])
      expect(ops[0].input).toContain("query: string")
      expect(ops[1].input).toContain("around:")

      const ran = yield* execute(
        runDoor,
        {
          script: `
            const found = await host.conversation.search({ query: "ambiguous" })
            const hit = found.hits[0]
            const win = await host.conversation.read({ conversation: hit.conversation, around: hit.node, before: 1, after: 1 })
            return { hitCount: found.hits.length, reply: win.turns[0].assistant }
          `,
        },
        ctx,
      )
      expect((ran.output as { value: unknown }).value).toEqual({
        hitCount: 1,
        reply: "Keep it ambiguous.",
      })
    }).pipe(
      Effect.provideService(CodeSandbox, {
        preparePure: () => {
          throw new Error("unused")
        },
        runCodeMode: bunRunCodeModeEffect,
      }),
    ),
  )
})
