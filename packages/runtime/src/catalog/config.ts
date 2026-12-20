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
    "The player's settings, each with its revision. With no ids: the routing whole (which provider and model each stage runs on, the hat it wears, the budget) and every provider, hat, pack and persona by kind, id and name. Name ids to read those settings whole: a provider with its models (format, effort, output ceiling, capabilities), a hat, a pack, a persona. Keys, request headers and proxies are not there at all: a provider's facts say only whether it has a key, its headers' names and where its proxy comes from.",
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
    "Preview edits to routing, a provider (except its key, headers and proxy), a hat, pack or persona. Give each JSON Pointer once against the value config.read returned, with value to set it or no value to remove it. Address array entries by id or index (/models/main/effort, /models/0/effort), append with /models/-. Give one line explaining why. Returns validation problems, the diff and a proposal to pass to config.apply.",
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
    "Apply a config.propose proposal unchanged, or give target, revision, changes and a one-line reason. Name each JSON Pointer once against the original revision (array id or index, - to append). Give from for the existing value, to for its replacement. Omit from for a new place or to for removal. Null is a value. Refuses stale revisions, mismatched from values and credential changes. Leaves an undoable receipt.",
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
    "Settings writes and opened edits to existing cards, newest first, with changes and standing (undoable, conflict if changed since, undone). Installing a new card leaves no receipt. In chat, only this conversation's receipts. Optionally filter by target.",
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
    "Put a setting back as it was before a write, by the write's receipt id. Refused when the setting changed since the write (the later change stands), or when the receipt was undone already.",
  input: Schema.Struct({ id: Schema.String }),
  output: ReceiptView,
  effects: { mutatesAsset: true },
  tier: "direct",
  receipt: (o) => o.receipt.id,
  changes: ({ receipt }) => [{ kind: receipt.targetKind, id: receipt.targetId }],
  run: ({ id }, ctx) => undoReceipt("receipts.undo", ctx, id),
})
