// The player's settings through the catalog (M3, north-star task 2): read what a diagnosis needs (agents, the hats,
// the providers and their models, with every key, header and proxy structurally absent), propose a repair as a diff with
// the writer's one line on why, apply it under a receipt, list the receipts and undo one. The split suits three callers:
// a conversation's model proposes (no side effect) and applies directly under a receipt; an outside agent applies with
// the explicit target and revision it read (gated by its outside-access scope); Code Mode only reads and proposes, the
// write left to a direct call. The mechanism is writes.ts.
import { Effect, Schema } from "effect"
import { BUILTIN_AGENTS } from "../agents/builtin.ts"
import { languageWorks } from "../agents/delta.ts"
import { CapabilityError } from "../capabilities/env.ts"
import { ObjectId } from "../ids.ts"
import { defineOp } from "./op.ts"
import {
  Change,
  JsonPointer,
  MutationReceipt,
  ReceiptView,
  snapshotHash as snapshot,
  TargetKind,
  TargetRef,
} from "./receipt.ts"
import { diffTarget } from "./merge.ts"
import { providerModelFacts, type ProviderFace } from "./provider-face.ts"
import { applyWrite, plan, PlannedWrite, receiptView, undoReceipt, writePorts } from "./writes.ts"
import { maskText, untrustedForModel } from "./untrusted.ts"

const FormatSchema = Schema.Literals(["anthropic", "openai-compatible", "gemini"])
const ProbeResult = Schema.Struct({
  formats: Schema.Array(FormatSchema),
  url: Schema.String,
  method: Schema.String,
  status: Schema.Int,
  ms: Schema.Finite,
  ok: Schema.Boolean,
  code: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
})

const SettingKind = Schema.Literals(["agent", "provider", "hat", "pack", "persona"])
const SettingRef = Schema.Struct({ kind: SettingKind, id: TargetRef.fields.id })

/** A write of a setting (a card is written only by the player opening a draft, drafts.ts). */
const SettingWrite = PlannedWrite.mapFields((f) => ({ ...f, target: SettingRef }))

const LISTED = ["agent", "provider", "hat", "pack", "persona"] as const

const Target = Schema.Struct({
  kind: TargetKind,
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  /** The target's revision: name it when proposing or applying a change of it. */
  revision: ObjectId,
  /** The setting whole: when named by id. */
  value: Schema.optionalKey(Schema.Json),
  facts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
type Target = typeof Target.Type

const nameIn = (value: Schema.Json): { name?: string } => {
  const name =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Schema.JsonObject)["name"]
      : undefined
  return typeof name === "string" ? { name } : {}
}

/** What each language-model work of a role declares: how it ends, what it asks of its model, whether it takes a hat. */
const agentFacts = (id: string): Target["facts"] => {
  const role = BUILTIN_AGENTS.find((a) => a.id === id)
  return (
    role && {
      works: Object.fromEntries(
        languageWorks(role).map((work) => {
          const { completion, demands, prompt } = role.works[work]
          return [work, { completion: completion.kind, ...demands, hat: prompt.parts.some((p) => p.kind === "hat") }]
        }),
      ),
    }
  )
}

export const configReadOp = /* @__PURE__ */ defineOp({
  name: "config.read",
  title: "Read the settings",
  description:
    "List agent roles, providers, hats, packs and personas with revisions. Pass ids for full settings and read-only facts. Provider facts: endpoints, header names, proxy mode, and models with the wire format and capabilities in force plus, where models.dev knows the name, what it claims (limits, reasoning options, USD per million tokens); a relay may map the name to another model or charge otherwise. Agent facts: works with completion shape, needs, prefers, cost tier and whether a hat fits. An agent holds each work's own settings under /works/<work> (model, effort, hat, userAdditions); a work without a model has none to run on. A work's effort (off | low | medium | high | max) overrides the model's default, so lower it first when a reasoning request is slow or times out; economy works default to the least reasoning that is safe. Connection settings cannot be written; keys, header values and proxy addresses stay private.",
  input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))) }),
  output: Schema.Struct({ targets: Schema.Array(Target) }),
  effects: {},
  tier: "direct",
  run: ({ ids }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("config.read", ctx)
      const listed = (yield* Effect.forEach(LISTED, (kind) =>
        Effect.map(ports.targets.list(kind), (all) => all.map((t) => ({ kind, ...t }))),
      )).flat()
      // read for the answer alone: no revision, write or receipt ever holds them
      const factsOf = ({ kind, id, value, facts }: (typeof listed)[number]): Target["facts"] =>
        kind === "provider"
          ? {
              ...facts,
              models: providerModelFacts(value as typeof ProviderFace.Encoded, ctx.ports.modelNames?.() ?? {}),
            }
          : kind === "agent"
            ? agentFacts(id)
            : facts
      const whole = (t: (typeof listed)[number]): Target => {
        const facts = factsOf(t)
        return {
          kind: t.kind,
          id: t.id,
          ...nameIn(t.value),
          revision: snapshot(t.value),
          value: t.value,
          ...(facts && { facts }),
        }
      }
      if (ids === undefined)
        return {
          targets: listed.map((t): Target => ({
            kind: t.kind,
            id: t.id,
            ...nameIn(t.value),
            revision: snapshot(t.value),
          })),
        }
      const unknown = ids.filter((id) => !listed.some((t) => t.id === id))
      if (unknown.length)
        return yield* new CapabilityError({
          capability: "config",
          code: "rejected",
          message: `config.read: no setting ${unknown.join(", ")}: config.read with no ids lists them all`,
        })
      return {
        targets: [...new Set(ids)].flatMap((id) => listed.filter((t) => t.id === id).map(whole)),
      }
    }),
})

export const configProposeOp = /* @__PURE__ */ defineOp({
  name: "config.propose",
  title: "Propose a settings change",
  description:
    "Preview JSON Pointer edits against a config.read revision and explain why in summary. Omit value to remove a field. Returns problems, a diff and, if valid, a proposal without writing.",
  input: Schema.Struct({
    target: SettingRef,
    revision: Schema.optionalKey(ObjectId),
    set: Schema.Array(Schema.Struct({ path: JsonPointer, value: Schema.optionalKey(Schema.Json) })).check(
      Schema.isMinLength(1),
    ),
    summary: PlannedWrite.fields.summary,
  }),
  output: Schema.Struct({
    ok: Schema.Boolean,
    problems: Schema.Array(Schema.String),
    changes: Schema.Array(Change),
    proposal: Schema.optionalKey(SettingWrite),
  }),
  effects: {},
  tier: "direct",
  run: ({ target, revision, set, summary }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("config.propose", ctx)
      const p = yield* plan("config.propose", ports, target, set)
      const stale = revision !== undefined && revision !== p.revision
      const problems = [
        ...(stale ? [`the setting stands at ${p.revision} now, not ${revision}: read it again`] : []),
        ...p.problems,
      ]
      const changes = diffTarget(target.kind, p.current, p.after)
      if (!changes.length) problems.push("the change changes nothing")
      return {
        ok: problems.length === 0,
        problems,
        changes,
        ...(problems.length === 0 && { proposal: { target, revision: p.revision, changes: p.planned, summary } }),
      }
    }),
})

export const configApplyOp = /* @__PURE__ */ defineOp({
  name: "config.apply",
  title: "Change a setting",
  description:
    "Apply a config.propose proposal unchanged and return an undoable receipt. Rejects stale revisions, mismatched prior values and credential edits.",
  input: SettingWrite,
  output: Schema.Struct({ receipt: MutationReceipt, changes: Schema.Array(Change), revision: ObjectId }),
  effects: { mutatesAsset: true },
  tier: "direct",
  receipt: (o) => o.receipt.id,
  changes: ({ receipt }) => [{ kind: receipt.targetKind, id: receipt.targetId }],
  run: (write, ctx) => applyWrite("config.apply", ctx, write),
})

export const configTestProviderOp = /* @__PURE__ */ defineOp({
  name: "config.testProvider",
  title: "Test a provider connection",
  description:
    "Send a minimal test request against a saved provider's stored endpoint and key (never a caller-supplied URL). Pass model to test a short completion, or omit it to test model listing. Pass format (and optionally endpoint) to try another protocol format on a saved endpoint.",
  input: Schema.Struct({
    provider: Schema.String,
    model: Schema.optionalKey(Schema.String),
    format: Schema.optionalKey(FormatSchema),
    endpoint: Schema.optionalKey(FormatSchema),
  }),
  output: Schema.Struct({ probes: Schema.Array(ProbeResult) }),
  effects: { spendsModel: true },
  tier: "direct",
  run: (input, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("config.testProvider", ctx)
      if (!ports.testProvider)
        return yield* new CapabilityError({
          capability: "config",
          code: "unavailable",
          message: "config.testProvider: this host cannot test provider connections",
        })
      const probes = yield* ports.testProvider(input)
      return {
        probes: probes.map((p) => ({
          ...p,
          url: maskText(p.url),
          ...(p.code !== undefined && { code: maskText(p.code) }),
          ...(p.error !== undefined && { error: untrustedForModel(p.error, 1024) }),
        })),
      }
    }),
})

export const receiptsListOp = /* @__PURE__ */ defineOp({
  name: "receipts.list",
  title: "List the receipts",
  description:
    "List receipts for settings and opened edits to existing cards, newest first, with diffs and undo status. Chat limits results to this conversation.",
  input: Schema.Struct({
    target: Schema.optionalKey(TargetRef),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ receipts: Schema.Array(ReceiptView) }),
  effects: {},
  tier: "direct",
  run: ({ target, limit = 20 }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("receipts.list", ctx)
      const found = yield* ports.receipts.list({
        ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
        ...(target && { target }),
        limit,
      })
      return { receipts: yield* Effect.forEach(found, (r) => receiptView(ports, r)) }
    }),
})

export const receiptsUndoOp = /* @__PURE__ */ defineOp({
  name: "receipts.undo",
  title: "Undo a write",
  description:
    "Reverse a receipt while keeping independent edits. Chats may undo only their own receipts. Conflicting or already undone writes are refused.",
  input: Schema.Struct({ id: Schema.String }),
  output: ReceiptView,
  effects: { mutatesAsset: true },
  tier: "direct",
  receipt: (o) => o.receipt.id,
  changes: ({ receipt }) => [{ kind: receipt.targetKind, id: receipt.targetId }],
  run: ({ id }, ctx) => undoReceipt("receipts.undo", ctx, id),
})
