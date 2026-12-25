// The player's settings through the catalog (M3, north-star task 2): read what a diagnosis needs (the routing, the hats,
// the providers and their models, with every key, header and proxy structurally absent), propose a repair as a diff with
// the writer's one line on why, apply it under a receipt, list the receipts and undo one. The split suits three callers:
// a conversation's model proposes (no side effect) and applies (the scope allows or asks, the approval card reads the
// diff off the call's own input); an outside agent applies with the explicit target and revision it read; Code Mode only
// reads and proposes (its asks are refusals), the write left to a direct call. The mechanism is writes.ts.
import { Effect, Schema } from "effect"
import { CapabilityError } from "../capabilities/env.ts"
import { ObjectId } from "../ids.ts"
import { defineOp } from "./op.ts"
import {
  Change,
  diffValues,
  JsonPointer,
  MutationReceipt,
  ReceiptView,
  ROUTING_ID,
  snapshotHash as snapshot,
  TargetKind,
  TargetRef,
} from "./receipt.ts"
import { applyWrite, plan, PlannedWrite, readTarget, receiptView, undoReceipt, writePorts } from "./writes.ts"

const SettingKind = Schema.Literals(["routing", "provider", "hat", "pack", "persona"])
const SettingRef = Schema.Struct({ kind: SettingKind, id: TargetRef.fields.id })

/** A write of a setting (a card is written only by the player opening a draft, drafts.ts). */
const SettingWrite = PlannedWrite.mapFields((f) => ({ ...f, target: SettingRef }))

const LISTED = ["provider", "hat", "pack", "persona"] as const

const Target = Schema.Struct({
  kind: TargetKind,
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  /** The target's revision: name it when proposing or applying a change of it. */
  revision: ObjectId,
  /** The setting whole: the routing always, any other when named by id. */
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

export const configReadOp = /* @__PURE__ */ defineOp({
  name: "config.read",
  title: "Read the settings",
  description:
    "Read routing and list providers, hats, packs and personas with revisions. Pass ids for full settings and provider facts. Keys, header values and proxy addresses stay private.",
  input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMinLength(1))) }),
  output: Schema.Struct({ targets: Schema.Array(Target) }),
  effects: {},
  tier: "direct",
  run: ({ ids }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("config.read", ctx)
      const { value: routing } = yield* readTarget("config.read", ports, { kind: "routing", id: ROUTING_ID })
      const listed = (yield* Effect.forEach(LISTED, (kind) =>
        Effect.map(ports.targets.list(kind), (all) => all.map((t) => ({ kind, ...t }))),
      )).flat()
      const whole = ({ kind, id, value, facts }: (typeof listed)[number]): Target => ({
        kind,
        id,
        ...nameIn(value),
        revision: snapshot(value),
        value,
        ...(facts && { facts }),
      })
      const routed: Target = { kind: "routing", id: ROUTING_ID, revision: snapshot(routing), value: routing }
      if (ids === undefined)
        return {
          targets: [
            routed,
            ...listed.map((t) => ({ kind: t.kind, id: t.id, ...nameIn(t.value), revision: snapshot(t.value) })),
          ],
        }
      const unknown = ids.filter((id) => id !== ROUTING_ID && !listed.some((t) => t.id === id))
      if (unknown.length)
        return yield* new CapabilityError({
          capability: "config",
          code: "rejected",
          message: `config.read: no setting ${unknown.join(", ")}: config.read with no ids lists them all`,
        })
      return {
        targets: [...new Set(ids)].flatMap((id) =>
          id === ROUTING_ID ? [routed] : listed.filter((t) => t.id === id).map(whole),
        ),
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
      const changes = diffValues(p.current, p.after)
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
