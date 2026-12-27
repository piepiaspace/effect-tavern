// The write side end to end in a conversation (#352 M3), on a fake model and the capability catalog, against whatever
// store and settings a caller opens: the runtime's in memory (test/chat-writes.test.ts) and the server's SQLite (server
// test/chat-writes.test.ts) run the same two scenarios. North-star task 2: a failed story call's incident chat reads the
// frozen evidence and the settings (no key anywhere in what it read), proposes taking the hat off, the player approves on
// the approval card (which shows the diff off the call's own input), the receipt lands on the tool call's fact, an undo
// by the player's hand puts the hat back, and an independent manual edit survives undo. Task 3: a card drafted with an
// error is refused with its diagnostics, repaired, validated, drafted, and the draft stands ready to open; an edit of a
// shelved card is drafted as changes at pointers into the card as read, entries named by their ids.
import { it } from "@effect/vitest"
import { fake, type FakeCall, type FakeReply, type Model, type Provider } from "@effect-tavern/provider"
import { Effect, Fiber, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import type { AgentDelta } from "../src/agents/definition.ts"
import type { ChatIncidentGrant, ChatModelPair, ChatSettings, ChatToolCallFact, ChatTurn } from "../src/chat.ts"
import type { ChatFrame } from "../src/chat-protocol.ts"
import { makeChatSession, type ChatSession } from "../src/chat-session.ts"
import type { ChatStore } from "../src/chat-store.ts"
import { freezeIncident } from "../src/catalog/incident.ts"
import type { OpContext } from "../src/catalog/op.ts"
import { snapshotHash, type Change } from "../src/catalog/receipt.ts"
import { catalog } from "../src/catalog/registry.ts"
import { cardsDraftOp, openDraft } from "../src/catalog/drafts.ts"
import { applyWrite, undoReceipt, type CardDraft, type PlannedWrite, type WritePorts } from "../src/catalog/writes.ts"
import type { Hat } from "../src/fragment.ts"
import { CardId, HatId, ModelId, NodeId, ProviderId, SecretId, StoryId } from "../src/ids.ts"
import * as Log from "../src/log.ts"
import { makeRunGate } from "../src/run-gate.ts"
import type { Call } from "../src/session.ts"

const MAIN: ChatModelPair = { provider: ProviderId.make("vendor"), model: ModelId.make("main") }
/** A key, its reference and a credential header: none may reach what the model reads. */
const KEY_SHAPES = /sk-live-|Bearer|vault-7/

export const VENDOR: Provider = {
  id: MAIN.provider,
  name: "Vendor",
  enabled: true,
  defaultFormat: "anthropic",
  endpoints: { anthropic: { url: "https://relay.example/v1" } },
  secret: SecretId.make("vault-7"),
  headers: { authorization: "Bearer sk-live-abcdefghijkl" },
  models: [{ id: MAIN.model, capabilities: { prefill: false } }, { id: ModelId.make("spare") }],
}
export const TOOL_HAT: Hat = {
  id: HatId.make("relay-hat"),
  name: "Relay hat",
  deliver: "tool",
  tool: { name: "narrative" },
}
export const NARRATOR = { kind: "agent", id: "builtin:narrator" } as const
export const NARRATOR_DELTA = { model: MAIN, hat: { kind: "use", id: TOOL_HAT.id } } as const satisfies AgentDelta

const failedCall = {
  kind: "call",
  phase: "narrate",
  msgs: [
    { role: "system", content: "THE STORY'S OWN TEXT" },
    { role: "user", content: "more of it" },
  ],
  out: undefined,
  usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
  ms: 300,
  model: "main",
  deliver: "tool",
  fault: { code: "bad-request", status: 400, message: "tool_choice is not supported with this relay", attempts: 1 },
} as unknown as Call

/** The grant a host freezes when the player opens a chat on the failed call. */
export const incidentGrant = (conversation: StoryId): ChatIncidentGrant => ({
  conversationId: conversation,
  nodeId: NodeId.make(3),
  boundAt: 1,
  frozenEvidence: freezeIncident({
    call: failedCall,
    route: { provider: "vendor", model: "main", format: "anthropic", host: "relay.example" },
    hat: TOOL_HAT,
  }),
})

/** What a scenario runs on: a chat's store (bound to `grant` when one is given), the host's write ports over settings
 *  seeded with VENDOR, TOOL_HAT and NARRATOR_DELTA, the player's own hand on a setting, and the host's card install. */
export interface OpenedWrites {
  readonly store: ChatStore
  readonly conversation: StoryId
  readonly ports: WritePorts
  readonly manual: (target: typeof NARRATOR, value: AgentDelta) => void
  readonly install: (card: Schema.Json, draft: CardDraft, at: number) => Effect.Effect<string>
}

const scripted = (script: (o: FakeCall, n: number) => FakeReply) => {
  const asked: FakeCall[] = []
  const model: Model = fake((o) => script(o, asked.push(o) - 1))
  return { asked, model }
}
const call = (name: string, input: unknown, id: string) => ({ text: "", toolCalls: [{ name, input, id }] })
/** A tool's result as the model read it: its value, or its error. */
const result = (o: FakeCall, id: string): { ok: boolean; value?: any; code?: string; message?: string } => {
  for (const m of o.prompt)
    if (m.role === "tool")
      for (const p of m.content)
        if (p.type === "tool-result" && p.toolCallId === id && "value" in p.output)
          return JSON.parse(p.output.value as string)
  return assert.fail(`no result ${id}`)
}
const facts = (t: ChatTurn): ChatToolCallFact[] =>
  t.steps.flatMap((s) => s.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
/** A gated run's frames as they come, on the default runtime as a host runs it. */
const read = (events: Stream.Stream<unknown>) => {
  const seen: ChatFrame[] = []
  const fiber = Effect.runFork(Stream.runForEach(events, (e) => Effect.sync(() => void seen.push(e as ChatFrame))))
  return { seen, fiber }
}
const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
const until = (what: string, ok: () => boolean, left = 1000): Effect.Effect<void> =>
  ok()
    ? Effect.void
    : left === 0
      ? Effect.sync(() => assert.fail(`never: ${what}`))
      : tick.pipe(Effect.andThen(Effect.suspend(() => until(what, ok, left - 1))))

const VALID = {
  id: "lantern",
  title: "Lantern keeper",
  fiction: [
    { id: "keeper", text: "She keeps the lamp." },
    { id: "wind", text: "The wind rises." },
    { id: "sea", text: "The sea is dark." },
  ],
  greetings: [],
  lore: [],
  guard: [],
}
const BROKEN = { ...VALID, fiction: "She keeps the lamp." }

export const chatWriteScenarios = (where: string, open: (settings: ChatSettings, grant: boolean) => OpenedWrites) => {
  const session = (settings: ChatSettings, grant: boolean, model: Model) => {
    const opened = open(settings, grant)
    const S = makeChatSession({
      store: opened.store,
      models: { resolve: () => ({ pair: MAIN, model }) },
      catalog: { ops: catalog, ports: { writes: opened.ports }, conversation: opened.conversation },
    })
    return { ...opened, S }
  }
  const node = (S: ChatSession, id: number) => Log.get(S.log, NodeId.make(id))
  /** The player's own hands (the host's doors, the command line). */
  const owner = (ports: WritePorts): OpContext => ({ surface: "http", ports: { writes: ports } })

  it.live(
    `${where}: an incident chat reads, proposes, is approved, leaves a receipt; undo restores it, a later hand stands`,
    () =>
      Effect.gen(function* () {
        const m = scripted((o, n) => {
          if (n === 0) return call("diagnostics_incident", {}, "i")
          if (n === 1) return call("config_read", { ids: [NARRATOR.id, VENDOR.id] }, "r")
          if (n === 2) {
            const read = result(o, "r").value as { targets: { id: string; revision: string }[] }
            const narrator = read.targets.find((t) => t.id === NARRATOR.id)!
            return call(
              "config_propose",
              {
                target: NARRATOR,
                revision: narrator.revision,
                set: [{ path: "/hat", value: { kind: "none" } }],
                summary: "Take the tool-delivery hat off: this relay refuses tool_choice",
              },
              "p",
            )
          }
          if (n === 3) return call("config_apply", result(o, "p").value.proposal, "a")
          return { text: `Done: ${result(o, "a").value.receipt.id}` }
        })
        const { S, ports, manual, ...opened } = session({ mode: "agent" }, true, m.model)
        const gate = makeRunGate(S.adapter)
        const { seen, fiber } = read(
          gate.begin(S.command({ kind: "send", input: { text: "Why did narrate fail?" } }), { answers: true }),
        )
        yield* until("asked", () => seen.some((e) => e.kind === "ask"))
        const q = seen.find((e) => e.kind === "ask")!
        assert.ok(q.kind === "ask")
        // the approval card reads the write off the question alone: which setting, what it holds, what goes, why
        assert.equal(q.question.kind, "approval")
        assert.deepEqual(q.question.op, "config.apply")
        const write = q.question.input as PlannedWrite
        assert.deepEqual(write.target, NARRATOR)
        assert.deepEqual(write.changes, [{ path: "/hat", from: NARRATOR_DELTA.hat, to: { kind: "none" } }])
        gate.answer(q.ask, { kind: "approval", approve: true }, q.runId)
        yield* Fiber.join(fiber)
        yield* gate.close

        // nothing of a key reached the model: not the incident, not the settings it read
        const prompts = JSON.stringify(m.asked.map((o) => o.prompt))
        assert.doesNotMatch(prompts, KEY_SHAPES)
        assert.doesNotMatch(prompts, /THE STORY'S OWN TEXT/)
        assert.match(JSON.stringify(result(m.asked[2], "r").value), /"hasKey":true/)

        const t = node(S, 0)
        const applied = facts(t).find((f) => f.name === "config_apply")!
        assert.equal(applied.status, "completed")
        assert.ok(applied.receiptId)
        const [receipt] = yield* ports.receipts.list({ conversation: opened.conversation })
        assert.deepEqual(
          [receipt.id, receipt.op, receipt.surface, receipt.callId, receipt.targetKind, receipt.targetId],
          [applied.receiptId, "config.apply", "chat", "a", NARRATOR.kind, NARRATOR.id],
        )
        // the fact's own output renders the diff with nothing fetched
        const { changes } = (applied.output as unknown as { value: { changes: Change[] } }).value
        assert.deepEqual(
          changes.toSorted((a, b) => a.path.localeCompare(b.path)),
          [
            { path: "/hat/id", before: TOOL_HAT.id },
            { path: "/hat/kind", before: "use", after: "none" },
          ],
        )
        const narrator = () => Effect.map(ports.targets.read(NARRATOR), (s) => s!.value)
        const repaired = yield* narrator()
        assert.deepEqual(repaired, { model: MAIN, hat: { kind: "none" } })

        // the player's own undo, no model needed
        const undone = yield* undoReceipt("receipts.undo", owner(ports), receipt.id)
        assert.equal(undone.standing, "undone")
        const restored = yield* narrator()
        assert.deepEqual(restored, NARRATOR_DELTA)
        const again = yield* Effect.flip(undoReceipt("receipts.undo", owner(ports), receipt.id))
        assert.equal(again.code, "conflict")

        // The same repair applied again, then the player changes the model by hand. Undo keeps the new model.
        const ctx = owner(ports)
        const second = yield* applyWrite("config.apply", ctx, write)
        const spare = { provider: VENDOR.id, model: ModelId.make("spare") }
        manual(NARRATOR, { model: spare, hat: { kind: "none" } })
        yield* undoReceipt("receipts.undo", ctx, second.receipt.id)
        const kept = yield* narrator()
        assert.deepEqual(kept, { model: spare, hat: NARRATOR_DELTA.hat })
      }),
  )

  it.effect(`${where}: a card drafted with an error is refused, repaired, validated and drafted, ready to open`, () =>
    Effect.gen(function* () {
      const m = scripted((o, n) => {
        if (n === 0) return call("cards_draft", { card: BROKEN, summary: "A lantern keeper on a cliff" }, "d1")
        if (n === 1) return call("cards_validate", { card: VALID }, "v")
        if (n === 2) return call("cards_draft", { card: VALID, summary: "A lantern keeper on a cliff" }, "d2")
        return { text: "Open it in the workshop." }
      })
      const { S, ports, install, conversation } = session({ mode: "agent" }, false, m.model)
      yield* Stream.runDrain(S.perform({ kind: "send", input: { text: "Make me a lantern keeper." } }))
      const first = result(m.asked[1], "d1").value
      assert.deepEqual([first.ok, first.draft], [false, undefined])
      assert.ok(
        first.diagnostics.some(
          (d: { path: string; level: string }) => d.level === "error" && d.path.startsWith("fiction"),
        ),
      )
      assert.equal(result(m.asked[2], "v").value.ok, true)
      const [d1, v, d2] = facts(node(S, 0))
      assert.deepEqual([d1.status, v.status, d2.status], ["completed", "completed", "completed"])
      const drafted = (
        d2.output as unknown as { value: { ok: boolean; draft: { id: string; card: string; conversation?: number } } }
      ).value
      assert.deepEqual([drafted.ok, drafted.draft.card, drafted.draft.conversation], [true, "lantern", conversation])
      const kept = yield* ports.drafts.list({ conversation })
      assert.deepEqual(
        kept.map((d) => d.id),
        [drafted.draft.id],
      )
      // nothing on the shelf until the player opens it; opened, it is a card, and a draft opens once
      const before = yield* ports.targets.read({ kind: "card", id: "lantern" })
      assert.equal(before, undefined)
      const opened = yield* openDraft(owner(ports), drafted.draft.id, install)
      assert.equal(opened.card, "lantern")
      const shelved = yield* ports.targets.read({ kind: "card", id: "lantern" })
      assert.ok(shelved)
      const twice = yield* Effect.flip(openDraft(owner(ports), drafted.draft.id, install))
      assert.equal(twice.code, "conflict")
      const revision = snapshotHash(shelved.value)
      const asNew = { ...VALID, id: "new-card" }
      const editOf = (...set: { path: string; value?: Schema.Json }[]) => ({
        edit: { card: CardId.make(VALID.id), revision, set },
      })
      const denials = [
        { card: { ...asNew, title: "sk-proj-abcdefghij" } },
        editOf({ path: "/title", value: "sk-proj-abcdefghij" }),
      ]
      const denied = yield* Effect.forEach(denials, (call) =>
        Effect.flip(cardsDraftOp.run({ ...call, summary: "Unsafe title" }, owner(ports))),
      )
      assert.deepEqual(
        denied.map((e) => e.code),
        ["denied", "denied"],
      )
      const catalogs = [{ id: "faces", baseUrl: "faces", items: [{ id: "a", variants: ["a.png"] }] }]
      const missing = yield* Effect.forEach(
        [{ card: { ...asNew, catalogs } }, editOf({ path: "/catalogs", value: catalogs })],
        (call) => cardsDraftOp.run({ ...call, summary: "Missing image" }, owner(ports)),
      )
      for (const m of missing) assert.ok(m.diagnostics.some((d) => d.message.includes("missing media file")))
      // an edit points into the card as read: an entry by its id, at the revision it was read at, keeping the id
      const refusals = yield* Effect.forEach(
        [
          {
            edit: { card: CardId.make(VALID.id), revision: snapshotHash({}), set: [{ path: "/title", value: "Old" }] },
          },
          editOf({ path: "/fiction/storm/text", value: "Thunder." }),
          editOf({ path: "/id", value: "harbour" }),
          editOf({ path: "/title", value: VALID.title }),
          { edit: { card: CardId.make("nowhere"), revision, set: [{ path: "/title", value: "X" }] } },
        ],
        (call) => cardsDraftOp.run({ ...call, summary: "Refused" }, owner(ports)),
      )
      assert.deepEqual(
        refusals.map((r) => [r.ok, r.draft, r.diagnostics.map((d) => d.path)]),
        [
          [false, undefined, ["edit.revision"]],
          [false, undefined, ["edit.set.0"]],
          [false, undefined, ["edit.set"]],
          [false, undefined, ["edit.set"]],
          [false, undefined, ["edit.card"]],
        ],
      )
      assert.match(refusals[1].diagnostics[0].message, /\/fiction\/storm: no entry has the id storm/)
      assert.match(refusals[4].diagnostics[0].message, /cards\.list/)
      const both = yield* Effect.flip(
        cardsDraftOp.run({ card: asNew, ...editOf({ path: "/title", value: "X" }), summary: "Both" }, owner(ports)),
      )
      assert.equal(both.code, "rejected")
      const saved = yield* ports.drafts.list({})
      assert.equal(saved.length, 1)
      // A state field named door_key is ordinary creative content.
      const text = "A torch bearer learns basic instructions. Key-concepts: key-moments, cookie: sweet."
      const edit = yield* cardsDraftOp.run(
        {
          ...editOf(
            { path: "/fiction/wind/text", value: text },
            { path: "/fiction/sea" },
            {
              path: "/state",
              value: {
                schema: { type: "object", properties: { door_key: { type: "string" } }, required: ["door_key"] },
                initial: { door_key: "brass" },
              },
            },
          ),
          summary: "Change the keeper's duties",
        },
        owner(ports),
      )
      assert.ok(edit.draft, JSON.stringify(edit.diagnostics))
      assert.deepEqual(
        edit.changes?.filter((c) => c.path.startsWith("/fiction")),
        [
          { path: "/fiction/wind/text", before: "The wind rises.", after: text },
          { path: "/fiction/sea", before: { ...VALID.fiction[2], enabled: true } },
        ],
      )
      const edited = yield* openDraft(owner(ports), edit.draft.id, install)
      assert.ok(edited.receipt)
      assert.match(JSON.stringify(edited.receipt.changes), /torch bearer learns basic instructions/)
      const after = yield* ports.targets.read({ kind: "card", id: VALID.id })
      assert.deepEqual((after!.value as { fiction: unknown[] }).fiction, [
        { ...VALID.fiction[0], enabled: true },
        { id: "wind", text, enabled: true },
      ])
    }),
  )
}
