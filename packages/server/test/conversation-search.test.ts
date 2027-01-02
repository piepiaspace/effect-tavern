import { describe, expect, it } from "@effect/vitest"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import { CodeSandbox } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CallContext } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import { catalogDoors } from "@effect-tavern/runtime/src/catalog/codemode.ts"
import {
  conversationReadOp,
  conversationSearchOp,
  MAX_CONVERSATION_OUTPUT_BYTES,
} from "@effect-tavern/runtime/src/catalog/conversations.ts"
import { execute } from "@effect-tavern/runtime/src/catalog/execute.ts"
import { catalog } from "@effect-tavern/runtime/src/catalog/registry.ts"
import { opsFor } from "@effect-tavern/runtime/src/catalog/surfaces.ts"
import { utf8Bytes } from "@effect-tavern/runtime/src/context-engine/evidence.ts"
import { CardId, NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import type { Turn } from "@effect-tavern/runtime/src/journal.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import { bunRunCodeModeEffect } from "@effect-tavern/runtime/support/sandbox.ts"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { openSqlite } from "../src/sqlite.ts"
import { workspaceFtsSearchSql, workspaceShortSearchSql } from "../src/sqlite-chat-search.ts"
import { upgrade } from "../src/sqlite-schema.ts"

const chatTurn = (
  id: number,
  parent: number | null,
  text: string,
  prose: string,
  extra?: Partial<ChatTurn>,
): ChatTurn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  input: { text },
  status: "generated",
  steps: prose ? [{ parts: [{ type: "text", text: prose }] }] : [],
  ...extra,
})

const stubCard = (id: CardId, title: string): Card => ({
  id,
  title,
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
})

const stubFacets = {
  fields: false,
  logic: false,
  theaters: false,
  lore: false,
  openings: false,
  tokens: 0,
}

const storyTurn = (id: number, parent: number | null, text: string, prose: string): Turn => ({
  id: NodeId.make(id),
  parent: parent === null ? null : NodeId.make(parent),
  seed: id,
  input: { text },
  deliveries: [],
  read: [],
  proseStatus: "generated",
  reply: [{ type: "text", text: prose }],
  theaters: {},
})

describe("SQLite conversation.search and conversation.read", () => {
  it.effect(
    "enforces workspace exclusion, self anchor isolation, abandoned branch exclusion, story isolation, steer indexing, redaction, 12 KiB cap, and code.run integration",
    () =>
      Effect.gen(function* () {
        const data = openSqlite(":memory:")
        try {
          // 1. Seed a real Story (kind = 'story') — must NEVER be searchable or readable by conversation.*
          const cardId = CardId.make("story-card")
          data.cards.put(stubCard(cardId, "Story Card"), stubFacets, { via: "file" })
          const storyId = data.stories.new(cardId)
          const sStore = data.store<Turn>(storyId)
          const st1 = storyTurn(0, null, "STORY_SECRET_TOKEN in input", "STORY_SECRET_TOKEN in prose")
          const [sLog, sChange] = Log.add(Log.of<Turn>(), st1)
          sStore.write(sChange, sLog)

          // 2. Seed Chat A ("Workshop Design") with reasoning, tool JSON, attachment body, abandoned sibling, and mid-turn steer
          const attHash = hashUtf8("ATTACHMENT_BODY_SECRET")
          const a0 = chatTurn(0, null, "Discuss the amber lantern motif", "We chose the brass lantern.", {
            input: {
              text: "Discuss the amber lantern motif",
              attachments: [
                {
                  name: "notes.txt",
                  mediaType: "text/plain",
                  hash: attHash,
                  byteLen: 22,
                  preview: "ATTACHMENT_BODY_SECRET",
                },
              ],
            },
            steps: [
              {
                parts: [
                  { type: "reasoning", text: "SECRET_REASONING_TOKEN" },
                  {
                    type: "tool-call",
                    call: {
                      toolCallId: "tc-1",
                      name: "cards_read",
                      input: { secret: "RAW_TOOL_INPUT_TOKEN" },
                      status: "completed",
                      output: { storage: "inline", value: { secret: "RAW_TOOL_OUTPUT_TOKEN" } },
                      ms: 12,
                    },
                  },
                  { type: "text", text: "We chose the brass lantern." },
                ],
              },
            ],
          })
          const { chat: createdA } = data.chats.create(
            { mode: "agent" },
            a0,
            new Map([[attHash, "ATTACHMENT_BODY_SECRET"]]),
          )
          const chatA = createdA.id
          data.chats.patch(chatA, { title: "Workshop Design" })
          const storeA = data.chatStore(chatA)
          // Abandoned sibling branch under a0
          const a1Abandoned = chatTurn(
            1,
            0,
            "ABANDONED_BRANCH_TOKEN and FILTER_FIRST_TOKEN",
            "Discarded reply on dead branch",
            { sibling: "retry" },
          )
          // Active branch under a0 with mid-turn steer input
          const a2Active = chatTurn(2, 0, "ACTIVE_BRANCH_TOKEN", "Final decision on active branch.", {
            sibling: "edit",
            steps: [
              {
                inputs: [{ mode: "steer", input: { text: "STEER_MIDTURN_TOKEN and FILTER_FIRST_TOKEN" } }],
                parts: [{ type: "text", text: "Final decision on active branch." }],
              },
            ],
          })
          // Huge turn on Chat A to test 12 KiB output cap
          const a3Huge = chatTurn(3, 2, "Huge turn marker", `HUGE_REPLY_${"测试字符".repeat(5_000)}`)
          let [logA] = Log.add(Log.of<ChatTurn>(), a0)
          for (const turn of [a1Abandoned, a2Active, a3Huge]) {
            const [nextLog, change] = Log.add(logA, turn)
            logA = nextLog
            storeA.write(change, logA, { node: turn.id, calls: [] })
          }

          // 3. Seed Chat B ("Current Chat") with settled turns, abandoned sibling, and an in-flight pending turn
          const b0 = chatTurn(0, null, "CURRENT_SETTLED_TOKEN", "Acknowledged earlier turn.")
          const { chat: createdB } = data.chats.create({ mode: "agent" }, b0)
          const chatB = createdB.id
          data.chats.patch(chatB, { title: "Current Chat" })
          const storeB = data.chatStore(chatB)
          const b1Abandoned = chatTurn(1, 0, "CURRENT_ABANDONED_TOKEN", "Abandoned retry.")
          const b2Ancestor = chatTurn(2, 0, "CURRENT_ANCESTOR_TOKEN", "Active settled ancestor.")
          const b3Pending = chatTurn(3, 2, "CURRENT_PENDING_ECHO_TOKEN", "", { status: "pending" })
          let [logB] = Log.add(Log.of<ChatTurn>(), b0)
          for (const turn of [b1Abandoned, b2Ancestor, b3Pending]) {
            const [nextLog, change] = Log.add(logB, turn)
            logB = nextLog
            storeB.write(change, logB, { node: turn.id, calls: [] })
          }

          // Call context from inside Chat B's pending turn (anchor = b2Ancestor.id)
          const ctxB: CallContext = {
            surface: "chat",
            authority: { kind: "owner" },
            conversation: chatB,
            conversationAnchor: b2Ancestor.id,
            ports: { conversations: data.conversations },
          }

          // A. Default workspace search excludes Chat B, excludes abandoned branches, excludes stories
          const wsLantern = yield* execute(conversationSearchOp, { query: "amber lantern" }, ctxB)
          const lanternHits = (wsLantern.output as { hits: { conversation: number; node: number; role: string }[] })
            .hits
          expect(lanternHits).toHaveLength(1)
          expect(lanternHits[0]).toMatchObject({ conversation: chatA, node: 0, role: "user" })

          const wsSelfExcluded = yield* execute(conversationSearchOp, { query: "CURRENT_SETTLED_TOKEN" }, ctxB)
          expect((wsSelfExcluded.output as { hits: unknown[] }).hits).toHaveLength(0)

          const wsAbandoned = yield* execute(conversationSearchOp, { query: "ABANDONED_BRANCH_TOKEN" }, ctxB)
          expect((wsAbandoned.output as { hits: unknown[] }).hits).toHaveLength(0)

          const wsStory = yield* execute(conversationSearchOp, { query: "STORY_SECRET_TOKEN" }, ctxB)
          expect((wsStory.output as { hits: unknown[] }).hits).toHaveLength(0)

          // B. Mid-turn steer/followUp is indexed, and active-branch filtering happens BEFORE limit truncation
          const wsSteer = yield* execute(conversationSearchOp, { query: "STEER_MIDTURN_TOKEN" }, ctxB)
          expect((wsSteer.output as { hits: { node: number; role: string }[] }).hits).toEqual([
            expect.objectContaining({ node: 2, role: "user" }),
          ])
          const wsFilterFirst = yield* execute(conversationSearchOp, { query: "FILTER_FIRST_TOKEN", limit: 1 }, ctxB)
          expect((wsFilterFirst.output as { hits: { node: number }[] }).hits).toEqual([
            expect.objectContaining({ node: 2 }),
          ])

          // C. Short (<3 codepoint) query works on workspace without FTS5
          const wsShort = yield* execute(conversationSearchOp, { query: "测试" }, ctxB)
          expect((wsShort.output as { hits: { conversation: number; node: number }[] }).hits).toEqual([
            expect.objectContaining({ conversation: chatA, node: 3 }),
          ])

          // D. Explicit scope: "self" searches ONLY settled ancestors of Chat B (no pending echo, no abandoned sibling)
          const selfSettled = yield* execute(
            conversationSearchOp,
            { query: "CURRENT_ANCESTOR_TOKEN", scope: "self" },
            ctxB,
          )
          expect((selfSettled.output as { hits: { conversation: number; node: number }[] }).hits).toEqual([
            expect.objectContaining({ conversation: chatB, node: 2 }),
          ])
          const selfPending = yield* execute(
            conversationSearchOp,
            { query: "CURRENT_PENDING_ECHO_TOKEN", scope: "self" },
            ctxB,
          )
          expect((selfPending.output as { hits: unknown[] }).hits).toHaveLength(0)
          const selfAbandoned = yield* execute(
            conversationSearchOp,
            { query: "CURRENT_ABANDONED_TOKEN", scope: "self" },
            ctxB,
          )
          expect((selfAbandoned.output as { hits: unknown[] }).hits).toHaveLength(0)

          // E. Reasoning, tool JSON, and attachment bodies are never searchable or readable
          yield* Effect.forEach(
            ["SECRET_REASONING_TOKEN", "RAW_TOOL_INPUT_TOKEN", "RAW_TOOL_OUTPUT_TOKEN", "ATTACHMENT_BODY_SECRET"],
            (secret) =>
              execute(conversationSearchOp, { query: secret }, ctxB).pipe(
                Effect.map((res) => {
                  expect((res.output as { hits: unknown[] }).hits, secret).toHaveLength(0)
                }),
              ),
            { discard: true },
          )

          // F. Searching or reading a story (kind = 'story') is strictly rejected
          const storySearchErr = yield* Effect.flip(
            execute(conversationSearchOp, { query: "STORY_SECRET_TOKEN", scope: { conversation: storyId } }, ctxB),
          )
          expect(storySearchErr.code).toBe("rejected")
          const storyReadErr = yield* Effect.flip(
            execute(conversationReadOp, { conversation: storyId, around: NodeId.make(0) }, ctxB),
          )
          expect(storyReadErr.code).toBe("rejected")

          // G. Reading an abandoned sibling or pending turn by guessed NodeId is strictly rejected
          const deadBranchReadErr = yield* Effect.flip(
            execute(conversationReadOp, { conversation: chatA, around: a1Abandoned.id }, ctxB),
          )
          expect(deadBranchReadErr.code).toBe("rejected")
          const selfDeadReadErr = yield* Effect.flip(
            execute(conversationReadOp, { conversation: "self", around: b1Abandoned.id }, ctxB),
          )
          expect(selfDeadReadErr.code).toBe("rejected")
          const selfPendingReadErr = yield* Effect.flip(
            execute(conversationReadOp, { conversation: "self", around: b3Pending.id }, ctxB),
          )
          expect(selfPendingReadErr.code).toBe("rejected")

          // H. Reading an active node returns chronological visible turns (with steer, without reasoning/tool/attachment)
          const readA = yield* execute(
            conversationReadOp,
            { conversation: chatA, around: a0.id, before: 1, after: 1 },
            ctxB,
          )
          const readAStr = JSON.stringify(readA.output)
          expect(readAStr).toContain("amber lantern")
          expect(readAStr).toContain("We chose the brass lantern.")
          expect(readAStr).toContain("STEER_MIDTURN_TOKEN")
          expect(readAStr).not.toContain("ABANDONED_BRANCH_TOKEN")
          expect(readAStr).not.toContain("SECRET_REASONING_TOKEN")
          expect(readAStr).not.toContain("RAW_TOOL_INPUT_TOKEN")
          expect(readAStr).not.toContain("RAW_TOOL_OUTPUT_TOKEN")
          expect(readAStr).not.toContain("ATTACHMENT_BODY_SECRET")
          const readAOut = readA.output as { turns: { node: number }[] }
          expect(readAOut.turns.map((t) => t.node)).toEqual([0, 2])

          // I. Huge turn stays <= 12 KiB (< 16 KiB CAS threshold)
          const readHuge = yield* execute(
            conversationReadOp,
            { conversation: chatA, around: a3Huge.id, before: 2, after: 0 },
            ctxB,
          )
          const hugeBytes = utf8Bytes(JSON.stringify(readHuge.output))
          expect(hugeBytes).toBeLessThanOrEqual(MAX_CONVERSATION_OUTPUT_BYTES)
          expect(hugeBytes).toBeLessThan(16 * 1024)
          expect((readHuge.output as { truncated: boolean }).truncated).toBe(true)

          // J. End-to-end QuickJS code.run with host.conversation.search + host.conversation.read over SQLite
          const chatOps = opsFor(catalog, { surface: "chat", within: ["conversation"] })
          const [, , runDoor] = catalogDoors(chatOps, "chat")
          const ran = yield* execute(
            runDoor,
            {
              script: `
                const found = await host.conversation.search({ query: "STEER_MIDTURN_TOKEN" })
                const hit = found.hits[0]
                const win = await host.conversation.read({ conversation: hit.conversation, around: hit.node, before: 1, after: 0 })
                return {
                  conversation: hit.conversation,
                  title: win.title,
                  nodes: win.turns.map((t) => t.node),
                }
              `,
            },
            ctxB,
          ).pipe(
            Effect.provideService(CodeSandbox, {
              preparePure: () => {
                throw new Error("unused")
              },
              runCodeMode: bunRunCodeModeEffect,
            }),
          )
          expect((ran.output as { value: unknown }).value).toEqual({
            conversation: chatA,
            title: "Workshop Design",
            nodes: [0, 2],
          })
        } finally {
          data.close()
        }
      }),
  )

  it.effect("P1-6: preserves interleaved turn-internal user/assistant order and reads long-turn tails via offset", () =>
    Effect.gen(function* () {
      const data = openSqlite(":memory:")
      try {
        const interleaved = chatTurn(0, null, "Ask A", "", {
          steps: [
            {
              parts: [
                { type: "reasoning", text: "HIDDEN_REASONING" },
                { type: "text", text: "Propose B" },
              ],
            },
            {
              inputs: [{ mode: "steer", input: { text: "Veto B" } }],
              parts: [{ type: "text", text: "Switch to C" }],
            },
          ],
        })
        const { chat: created } = data.chats.create({ mode: "agent" }, interleaved)
        const chatId = created.id
        data.chats.patch(chatId, { title: "Order & Tail" })
        const store = data.chatStore(chatId)
        const tailText = `${"x".repeat(14_200)} TAIL_NEEDLE_WORD`
        const longTurn = chatTurn(1, 0, "Long request", tailText)
        let log = Log.of<ChatTurn>({ nodes: [interleaved], head: interleaved.id })
        const [next, change] = Log.add(log, longTurn)
        log = next
        store.write(change, log)

        const ctx: CallContext = {
          surface: "chat",
          authority: { kind: "owner" },
          ports: { conversations: data.conversations },
        }

        // 1. Real chronological order preserved in `messages` without reasoning
        const readOrder = yield* execute(
          conversationReadOp,
          { conversation: chatId, around: NodeId.make(0), before: 0, after: 0 },
          ctx,
        )
        const turn0 = (readOrder.output as { turns: { messages?: { role: string; text: string }[] }[] }).turns[0]
        expect(turn0.messages).toEqual([
          { role: "user", text: "Ask A" },
          { role: "assistant", text: "Propose B" },
          { role: "user", text: "Veto B" },
          { role: "assistant", text: "Switch to C" },
        ])
        expect(JSON.stringify(readOrder.output)).not.toContain("HIDDEN_REASONING")

        // 2. Long turn tail hit found by search, truncated at offset 0, readable via offset
        const found = yield* execute(
          conversationSearchOp,
          { query: "TAIL_NEEDLE_WORD", scope: { conversation: chatId } },
          ctx,
        )
        expect((found.output as { hits: unknown[] }).hits).toHaveLength(1)

        const headRead = yield* execute(
          conversationReadOp,
          { conversation: chatId, around: NodeId.make(1), before: 0, after: 0 },
          ctx,
        )
        expect((headRead.output as { truncated: boolean }).truncated).toBe(true)
        expect(JSON.stringify(headRead.output)).not.toContain("TAIL_NEEDLE_WORD")

        const tailRead = yield* execute(
          conversationReadOp,
          { conversation: chatId, around: NodeId.make(1), before: 0, after: 0, offset: 13_500 },
          ctx,
        )
        expect(JSON.stringify(tailRead.output)).toContain("TAIL_NEEDLE_WORD")
      } finally {
        data.close()
      }
    }),
  )

  it("EXPLAIN QUERY PLAN avoids recursive CTEs and temp B-tree sorts on workspace search", () => {
    const db = new Database(":memory:")
    try {
      upgrade(db, 0)
      const explain = (sql: string, ...params: (string | number)[]) =>
        (db.query(`explain query plan ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail)

      for (const [exclude, params] of [
        [false, [JSON.stringify(["lantern"]), 9, '"lantern"']],
        [true, [JSON.stringify(["lantern"]), 9, '"lantern"', 1]],
      ] as const) {
        const plan = explain(workspaceFtsSearchSql(exclude), ...params)
        expect(plan.some((d) => /node_fts/i.test(d))).toBe(true)
        expect(plan.some((d) => /SEARCH nt USING INTEGER PRIMARY KEY/i.test(d))).toBe(true)
        expect(plan.some((d) => /MATERIALIZE line|RECURSIVE/i.test(d))).toBe(false)
      }

      for (const [exclude, params] of [
        [false, [JSON.stringify(["灯"]), 9]],
        [true, [JSON.stringify(["灯"]), 9, 1]],
      ] as const) {
        const plan = explain(workspaceShortSearchSql(exclude), ...params)
        const pageEnd = plan.indexOf("SCAN p")
        expect(pageEnd).toBeGreaterThan(0)
        const pagePlan = plan.slice(0, pageEnd)
        expect(pagePlan.some((d) => /USING INDEX story_kind_updated/i.test(d))).toBe(true)
        expect(pagePlan.some((d) => /USING INDEX node_text_active/i.test(d))).toBe(true)
        expect(pagePlan.some((d) => /USE TEMP B-TREE FOR ORDER BY/i.test(d))).toBe(false)
        expect(pagePlan.some((d) => /MATERIALIZE line|RECURSIVE/i.test(d))).toBe(false)
      }
    } finally {
      db.close()
    }
  })
})
