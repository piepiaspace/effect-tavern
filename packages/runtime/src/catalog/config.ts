// The player's settings through the catalog (M3, north-star task 2): read what a diagnosis needs (the routing, the hats,
// the providers and their models, with every key, header and proxy structurally absent), propose a repair as a diff with
// the writer's one line on why, apply it under a receipt, list the receipts and undo one. The split suits three callers:
// a conversation's model proposes (no side effect) and applies (the scope allows or asks, the approval card reads the
// diff off the call's own input); an outside agent applies with the explicit target and revision it read; Code Mode only
// reads and proposes (its asks are refusals), the write left to a direct call. The mechanism is writes.ts.
import { Effect, Schema } from "effect"
import type { CapabilityError } from "../capabilities/env.ts"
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

const DIAGNOSIS: readonly (typeof SettingKind.Type)[] = ["routing", "provider", "hat"]

const Target = Schema.Struct({
  kind: TargetKind,
  id: Schema.String,
  /** The target's revision: name it when proposing or applying a change of it. */
  revision: ObjectId,
  value: Schema.Json,
  facts: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})

export const configReadOp = /* @__PURE__ */ defineOp({
  name: "config.read",
  title: "Read the settings",
  description:
    "The player's settings a diagnosis needs, each with its revision: the routing (which provider and model each stage runs on, and the hat it wears), the hats, and the providers with their models (format, effort, output ceiling, capabilities). Keys, request headers and proxies are not there at all: a provider's facts say only whether it has a key, its headers' names and where its proxy comes from. Name kinds to read packs or personas too, or an id to read one.",
  input: Schema.Struct({
    kinds: Schema.optionalKey(Schema.Array(SettingKind)),
    id: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ targets: Schema.Array(Target) }),
  effects: {},
  tier: "direct",
  group: "settings",
  run: ({ kinds = DIAGNOSIS, id }, ctx) =>
    Effect.gen(function* () {
      const ports = yield* writePorts("config.read", ctx)
      const read = (kind: typeof SettingKind.Type): Effect.Effect<(typeof Target.Type)[], CapabilityError> =>
        kind === "routing"
          ? id !== undefined && id !== ROUTING_ID
            ? Effect.succeed([])
            : Effect.map(readTarget("config.read", ports, { kind, id: ROUTING_ID }), ({ value }) => [
                { kind, id: ROUTING_ID, revision: snapshot(value), value },
              ])
          : Effect.map(ports.targets.list(kind), (listed) =>
              listed
                .filter((t) => id === undefined || t.id === id)
                .map((t) => ({
                  kind,
                  id: t.id,
                  revision: snapshot(t.value),
                  value: t.value,
                  ...(t.facts && { facts: t.facts }),
                })),
            )
      const found = yield* Effect.forEach(kinds, (kind) => read(kind))
      return { targets: found.flat() }
    }),
})

export const configProposeOp = /* @__PURE__ */ defineOp({
  name: "config.propose",
  title: "Propose a settings change",
  description:
    "Work out a change of one setting (the routing, a provider's fields other than its key, headers and proxy, a hat, a pack, a persona) without making it: each place to change as a JSON Pointer into the value config.read gave (/stages/narrate/model, /models/0/effort, /deliver) and the value to put there (leave value out to take the field out), with one line saying why for the player. Answers whether it would pass the setting's checks, what it changes, and the proposal to hand to config.apply as it is.",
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
  group: "settings",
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
    "Make a change config.propose worked out (pass its proposal as it is), or one written by hand: the target, the revision it was read at, each place with what it holds now (from) and what to put there (to), and one line saying why for the player. Refused when the setting moved since it was read, or when a change touches a key. Leaves a receipt the player can undo.",
  input: SettingWrite,
  output: Schema.Struct({ receipt: MutationReceipt, changes: Schema.Array(Change), revision: ObjectId }),
  effects: { mutatesAsset: true },
  tier: "direct",
  group: "settings",
  receipt: (o) => o.receipt.id,
  changes: ({ receipt }) => [{ kind: receipt.targetKind, id: receipt.targetId }],
  run: (write, ctx) => applyWrite("config.apply", ctx, write),
})

export const receiptsListOp = /* @__PURE__ */ defineOp({
  name: "receipts.list",
  title: "List the receipts",
  description:
    "The writes left with a receipt, newest first, each with what it changed and whether it can be undone now (undoable; conflict: the setting changed since; undone). In a conversation, its own; name a target for that setting's.",
  input: Schema.Struct({
    target: Schema.optionalKey(TargetRef),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ receipts: Schema.Array(ReceiptView) }),
  effects: {},
  tier: "direct",
  group: "settings",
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
  group: "settings",
  receipt: (o) => o.receipt.id,
  changes: ({ receipt }) => [{ kind: receipt.targetKind, id: receipt.targetId }],
  run: ({ id }, ctx) => undoReceipt("receipts.undo", ctx, id),
})
