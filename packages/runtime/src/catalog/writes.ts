// The write mechanism (M3): every write through the catalog lands here, the same from every surface. A target (receipt.ts
// `TargetRef`) is read as its value (its face: for a provider, everything but its key, its headers and its proxy, which
// no port lends); its revision on the catalog is that value's hash. A write names the revision it was decided on and,
// change by change, what it found and what it leaves; the credential guard reads both full snapshots;
// the value it would leave is checked as its kind (an agent pair names a model a provider lists, a hat's name is its
// own, a card passes the shelf's gate); then the host lands it, the receipt and both values in its blob store in one
// transaction, refusing it when the target moved meanwhile (`WritePorts.targets.write`). An undo is the same write
// backwards, merged over subsequent independent edits. Browser-safe.
import { Clock, Effect, Schema } from "effect"
import type { Format } from "@effect-tavern/provider/src/url.ts"
import { CapabilityError, capabilityOf, type OpPath } from "../capabilities/env.ts"
import { ObjectId, StoryId } from "../ids.ts"
import type { AgentDelta } from "../agents/definition.ts"
import { normalizedAsset } from "../storage.ts"
import { checkTarget } from "./check-target.ts"
import { diffTarget, mergeTarget } from "./merge.ts"
import type { OpContext } from "./op.ts"
import { Surface } from "./op.ts"
import {
  assertNoCredentialOverlap,
  JsonPointer,
  putAll,
  snapshotHash,
  TargetRef,
  undoStanding,
  valueAt,
  type Change,
  type MutationReceipt,
  type ReceiptView,
  type TargetKind,
} from "./receipt.ts"

/** A target as a port lends it: its value (the face receipts address) and, for a provider, the facts about what the face
 *  leaves out (whether it has a key, its headers' names, its proxy), never their values. */
export interface TargetState {
  readonly value: Schema.Json
  readonly facts?: { readonly [k: string]: Schema.Json }
}

/** A write as the host lands it: `value` over the target, only while it still stands at `expect` (its value's hash),
 *  with the receipt it issues (both values kept in the blob store under their hashes) or the receipt it undoes. */
export interface TargetWrite {
  readonly target: TargetRef
  readonly expect: ObjectId
  readonly value: Schema.Json
  readonly opening?: CardDraft
  readonly mark:
    | { readonly issue: MutationReceipt; readonly before: Schema.Json }
    | { readonly undo: readonly MutationReceipt[]; readonly at: number }
    /** Nothing changes: the target is only held to `expect` with the others written beside it. */
    | { readonly hold: true }
}

/** The host refused a write because the target no longer stands where it was read (`revision`: where it stands now;
 *  none: it is gone), or because its own gate refused the value (`problem`). Nothing was written. */
export class TargetRefused extends Schema.TaggedError<TargetRefused>()("tavern/TargetRefused", {
  /** Which of the writes made together it was; none: the one there was. */
  target: Schema.optionalKey(TargetRef),
  revision: Schema.optionalKey(ObjectId),
  problem: Schema.optionalKey(Schema.String),
}) {}

/** A card drafted for the player to open in the workshop (drafts.ts): the card whole in the blob store under `hash`,
 *  and, for an edit of a shelved card, the card and the revision it was drafted from. Opened, it records the card it
 *  became. */
export const CardDraft = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
  /** The drafted card's id and title. */
  card: Schema.String,
  title: Schema.optionalKey(Schema.String),
  hash: ObjectId,
  base: Schema.optionalKey(Schema.Struct({ card: Schema.String, revision: Schema.NullOr(ObjectId) })),
  surface: Surface,
  conversation: Schema.optionalKey(StoryId),
  callId: Schema.optionalKey(Schema.String),
  createdAt: Schema.Int,
  openedAt: Schema.optionalKey(Schema.Int),
  openedCard: Schema.optionalKey(Schema.String),
})
export type CardDraft = typeof CardDraft.Type

/** The kinds a list reads (cards are the shelf's, read one by one). */
export type ListedKind = Exclude<TargetKind, "card">

/** One connection probe result (mirrors `@effect-tavern/provider` `Probe`, browser-safe). */
export interface ProviderProbe {
  readonly formats: readonly Format[]
  readonly url: string
  readonly method: string
  readonly status: number
  readonly ms: number
  readonly ok: boolean
  readonly code?: string
  readonly error?: string
}

/** The host's writable stores, lent to the catalog per call (op.ts `OpPorts.writes`). No port reads a secret. */
export interface WritePorts {
  readonly mediaPaths?: (id: string) => Effect.Effect<readonly string[]>
  /** Why a role cannot take these settings (agents/check.ts `deltaProblems`, over the host's library). */
  readonly roleProblems: (id: string, delta: AgentDelta) => Effect.Effect<readonly string[]>
  /** Minimal connection probe against a saved provider's stored endpoint and key (never a caller-supplied URL). */
  readonly testProvider?: (input: {
    readonly provider: string
    readonly model?: string
    readonly format?: Format
    readonly endpoint?: Format
  }) => Effect.Effect<readonly ProviderProbe[], CapabilityError>
  readonly targets: {
    readonly read: (target: TargetRef) => Effect.Effect<TargetState | undefined>
    readonly list: (kind: ListedKind) => Effect.Effect<readonly (TargetState & { readonly id: string })[]>
    readonly write: (write: TargetWrite) => Effect.Effect<void, TargetRefused>
    /** Settings written in one transaction, all of them or none. A card is the shelf's to write, never among them. */
    readonly writeAll: (writes: readonly TargetWrite[]) => Effect.Effect<void, TargetRefused>
  }
  /** A value kept in the blob store, by its hash (a receipt's before and after, a draft's card). */
  readonly blob: (hash: ObjectId) => Effect.Effect<Schema.Json | undefined>
  readonly receipts: {
    readonly get: (id: string) => Effect.Effect<MutationReceipt | undefined>
    /** Newest first: a conversation's, a target's, or (neither) every one, at most `limit`. */
    readonly list: (query: {
      readonly conversation?: StoryId
      readonly target?: TargetRef
      readonly limit?: number
    }) => Effect.Effect<readonly MutationReceipt[]>
  }
  readonly drafts: {
    readonly steps: (
      id: string,
    ) => Effect.Effect<readonly { seq: number; summary: string; hash: ObjectId; createdAt: number }[]>
    /** Kept with the card's body (stored under `draft.hash`) and, for an edit of a shelved card, its base's. A revision
     *  takes the place of `prior`, which becomes a step of it: refused when `prior` was opened or revised meanwhile. */
    readonly put: (
      draft: CardDraft,
      card: Schema.Json,
      base?: Schema.Json,
      prior?: CardDraft,
    ) => Effect.Effect<void, TargetRefused>
    readonly get: (id: string) => Effect.Effect<CardDraft | undefined>
    readonly list: (query: {
      readonly conversation?: StoryId
      readonly limit?: number
    }) => Effect.Effect<readonly CardDraft[]>
    /** Thrown away by the player; false when there was none. */
    readonly discard: (id: string) => Effect.Effect<boolean>
  }
}

/** Per-target limit. Compact continuous edits at the tail to preserve their initial snapshot. */
export const RECEIPTS_PER_TARGET = 32
/** How many earlier versions a draft keeps for its writer, newest first. */
export const STEPS_PER_DRAFT = 32
/** How many drafts made outside any conversation (MCP, the SDK) are kept; a conversation's go with it. */
export const LOOSE_DRAFTS = 32

const fail = (op: OpPath, code: CapabilityError["code"], message: string) =>
  new CapabilityError({ capability: capabilityOf(op), code, message: `${op}: ${message}` })

/** The ports, or the call is unavailable on this host. */
export const writePorts = (op: OpPath, ctx: OpContext): Effect.Effect<WritePorts, CapabilityError> =>
  ctx.ports.writes
    ? Effect.succeed(ctx.ports.writes)
    : Effect.fail(fail(op, "unavailable", "this host lends no settings"))

const nameOf = (t: TargetRef) => `${t.kind} ${t.id}`

/** A target's state; a missing one is refused, naming it. */
export const readTarget = (op: OpPath, ports: WritePorts, target: TargetRef) =>
  Effect.flatMap(ports.targets.read(target), (state) =>
    state ? Effect.succeed(state) : Effect.fail(fail(op, "rejected", `no ${nameOf(target)}`)),
  )

// ── A write ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One place a write changes, as a caller names it: the value it found there (`from`; absent: nothing there, which
 *  `null` is not: null is a value a setting may hold) and the value it leaves (`to`; absent: taken out). The receipt
 *  keeps both whole values, so an undo puts back exactly what was there, absence included. */
export const PlannedChange = Schema.Struct({
  path: JsonPointer,
  from: Schema.optionalKey(Schema.Json),
  to: Schema.optionalKey(Schema.Json),
})
export type PlannedChange = typeof PlannedChange.Type

/** A write whole: its target, the revision it was decided on, its changes and the writer's one line on why. */
export const PlannedWrite = Schema.Struct({
  target: TargetRef,
  revision: ObjectId,
  changes: Schema.Array(PlannedChange).check(Schema.isMinLength(1)),
  summary: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200)),
})
export type PlannedWrite = typeof PlannedWrite.Type

/** Walk the same set for a draft, a proposal and a hand-written application. Drafts collect every bad path. */
export const applied = (op: OpPath, ...args: Parameters<typeof putAll>) =>
  Effect.try({
    try: () => putAll(...args) ?? null,
    catch: (e) => fail(op, "rejected", e instanceof Error ? e.message : String(e)),
  })

/** What a write would do, decided but not landed: the target's value now and after, the planned changes (each with what
 *  it finds now), and the check's problems. Refused outright when it touches credential material. */
export const plan = (
  op: OpPath,
  ports: WritePorts,
  target: TargetRef,
  set: readonly { readonly path: string; readonly value?: Schema.Json }[],
) =>
  Effect.gen(function* () {
    const { value: current } = yield* readTarget(op, ports, target)
    const changes = set.map((s) => ({ path: s.path, to: s.value }))
    const after = yield* applied(op, current, changes)
    yield* assertNoCredentialOverlap(op, after, current, target.kind === "provider")
    const checked = yield* checkTarget(ports, target, after)
    const planned: PlannedChange[] = set.map((s) => {
      const from = valueAt(current, s.path)
      return { path: s.path, ...(from !== undefined && { from }), ...(s.value !== undefined && { to: s.value }) }
    })
    return {
      revision: snapshotHash(current),
      current,
      after: checked.value === undefined ? after : normalizedAsset(target.kind, checked.value),
      planned,
      problems: checked.problems,
    }
  })

const newId = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`

const refusedAs = (op: OpPath, target: TargetRef) => (e: TargetRefused) =>
  e.problem !== undefined
    ? fail(op, "rejected", e.problem)
    : fail(
        op,
        "conflict",
        `${nameOf(e.target ?? target)} changed meanwhile${e.revision ? ` (it stands at ${e.revision})` : " (it is gone)"}; read it again`,
      )

/** The credential guard over a target's whole new value. A role has no field for a credential and the player's own words
 *  are theirs to keep, so what they set on one is not searched for the look of a key. */
const guarded = (op: OpPath, ctx: OpContext, target: TargetRef, value: Schema.Json, current: Schema.Json) =>
  ctx.player && target.kind === "agent"
    ? Effect.void
    : assertNoCredentialOverlap(op, value, current, target.kind === "provider")

/** A target's next value decided, not landed: the revision it was decided on still the target's, the credential guard,
 *  the kind's check, and the receipt it would leave. No receipt: it changes nothing. */
const decided = (
  op: OpPath,
  ctx: OpContext,
  ports: WritePorts,
  { target, revision, summary }: Pick<PlannedWrite, "target" | "revision" | "summary">,
  next: (current: Schema.Json) => Effect.Effect<Schema.Json, CapabilityError>,
) =>
  Effect.gen(function* () {
    yield* assertNoCredentialOverlap(op, summary, undefined)
    const { value: current } = yield* readTarget(op, ports, target)
    const now = snapshotHash(current)
    if (now !== revision)
      return yield* fail(op, "conflict", `${nameOf(target)} stands at ${now}, not ${revision}: read it again`)
    const after = yield* next(current)
    yield* guarded(op, ctx, target, after, current)
    const checked = yield* checkTarget(ports, target, after, ctx.player)
    if (checked.problems.length || checked.value === undefined)
      return yield* fail(op, "rejected", checked.problems.join("; "))
    const value = normalizedAsset(target.kind, checked.value)
    const afterHash = snapshotHash(value)
    const receipt: MutationReceipt = {
      id: newId("r-"),
      op,
      summary,
      targetKind: target.kind,
      targetId: target.id,
      beforeHash: now,
      afterHash,
      surface: ctx.surface,
      ...(ctx.conversation !== undefined && { conversation: ctx.conversation }),
      ...(ctx.callId !== undefined && { callId: ctx.callId }),
      createdAt: yield* Clock.currentTimeMillis,
    }
    return { target, current, value, receipt, unchanged: afterHash === now }
  })

/** A planned write landed: each change finding what it says it finds, the write decided, then the host's one transaction
 *  with the receipt. The receipt, what changed, and the revision the target stands at now. */
export const applyWrite = (
  op: OpPath,
  ctx: OpContext,
  write: PlannedWrite,
  opening?: CardDraft,
): Effect.Effect<{ receipt: MutationReceipt; changes: Change[]; revision: ObjectId }, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const { target, changes } = write
    const { current, value, receipt, unchanged } = yield* decided(op, ctx, ports, write, (current) =>
      Effect.gen(function* () {
        const after = yield* applied(op, current, changes)
        const moved = changes.flatMap((c) => {
          const found = valueAt(current, c.path)
          const at = c.path || "the whole value"
          if (found === undefined) return c.from === undefined ? [] : [`${at} holds nothing: leave its from out`]
          if (c.from !== undefined && snapshotHash(found) === snapshotHash(c.from)) return []
          return [
            `${at} holds ${JSON.stringify(found)}${c.from === undefined ? "" : ", not what its from says"}: give that as its from`,
          ]
        })
        return moved.length ? yield* fail(op, "rejected", moved.join("; ")) : after
      }),
    )
    if (!opening && unchanged) return yield* fail(op, "rejected", "the write changes nothing")
    yield* ports.targets
      .write({
        target,
        expect: receipt.beforeHash,
        value,
        ...(opening && { opening }),
        mark: { issue: receipt, before: current },
      })
      .pipe(Effect.mapError(refusedAs(op, target)))
    return { receipt, changes: diffTarget(target.kind, current, value), revision: receipt.afterHash }
  })

/** A setting's next value whole, as a form or a command line hands it in. */
export interface WholeWrite extends Pick<PlannedWrite, "target" | "summary"> {
  /** The revision it was decided on; none: whatever stands now. */
  readonly revision?: ObjectId | undefined
  readonly value: Schema.Json
}

/** Settings written whole, together: every one of them checked and held to its revision, then all of them in one
 *  transaction or none, each under a receipt of its own. One already as asked is held with the rest and leaves no
 *  receipt. */
export const applyWhole = (
  op: OpPath,
  ctx: OpContext,
  writes: readonly WholeWrite[],
): Effect.Effect<readonly MutationReceipt[], CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const named = new Set(writes.map(({ target }) => nameOf(target)))
    if (named.size !== writes.length) return yield* fail(op, "rejected", "name each setting once")
    const made = yield* Effect.forEach(writes, ({ target, revision, summary, value }) =>
      Effect.gen(function* () {
        const at = revision ?? snapshotHash((yield* readTarget(op, ports, target)).value)
        return yield* decided(op, ctx, ports, { target, revision: at, summary }, () => Effect.succeed(value))
      }),
    )
    const changed = made.filter((w) => !w.unchanged)
    if (!changed.length) return []
    yield* ports.targets
      .writeAll(
        made.map(({ target, current, value, receipt, unchanged }) => ({
          target,
          expect: receipt.beforeHash,
          value,
          mark: unchanged ? { hold: true } : { issue: receipt, before: current },
        })),
      )
      .pipe(Effect.mapError(refusedAs(op, writes[0].target)))
    return changed.map((w) => w.receipt)
  })

/** A receipt as a client draws it: what it changed (off the two values it keeps) and whether it can be undone now. */
export const receiptView = (ports: WritePorts, receipt: MutationReceipt): Effect.Effect<ReceiptView> =>
  Effect.gen(function* () {
    const [before, after, state] = yield* Effect.all([
      ports.blob(receipt.beforeHash),
      ports.blob(receipt.afterHash),
      ports.targets.read({ kind: receipt.targetKind, id: receipt.targetId }),
    ])
    return {
      receipt,
      changes: diffTarget(receipt.targetKind, before, after),
      standing: undoStanding(receipt, state?.value, before, after),
    }
  })

/** Batch receipt views for one request: deduplicates target reads and hashes each unique target at most once. */
export const receiptViews = (ports: WritePorts, receipts: readonly MutationReceipt[]): Effect.Effect<ReceiptView[]> =>
  Effect.gen(function* () {
    if (!receipts.length) return []
    const targets = new Map<string, TargetState | undefined>()
    const hashes = new Map<string, ObjectId>()
    return yield* Effect.forEach(receipts, (receipt) =>
      Effect.gen(function* () {
        const key = `${receipt.targetKind}:${receipt.targetId}`
        const [before, after, state] = yield* Effect.all([
          ports.blob(receipt.beforeHash),
          ports.blob(receipt.afterHash),
          targets.has(key)
            ? Effect.succeed(targets.get(key))
            : Effect.map(ports.targets.read({ kind: receipt.targetKind, id: receipt.targetId }), (s) => {
                targets.set(key, s)
                return s
              }),
        ])
        let currentHash: ObjectId | undefined
        if (receipt.undoneAt === undefined && state !== undefined) {
          currentHash = hashes.get(key)
          if (currentHash === undefined) {
            currentHash = snapshotHash(state.value)
            hashes.set(key, currentHash)
          }
        }
        return {
          receipt,
          changes: diffTarget(receipt.targetKind, before, after),
          standing: undoStanding(receipt, state?.value, before, after, currentHash),
        }
      }),
    )
  })

/** Whether `ctx` is the writer that left `made`: the same conversation, or outside any the same surface. */
export const sameWriter = (made: Pick<MutationReceipt, "surface" | "conversation">, ctx: OpContext): boolean =>
  made.conversation === ctx.conversation && (ctx.conversation !== undefined || made.surface === ctx.surface)

/** A receipt undone: the inverse edit merged over the target as it stands, checked as its kind. The player's own hands
 *  (`http`) undo any receipt, any other caller only its own. `segment`: with the conversation's unbroken run of writes
 *  that ends at this one, back to what stood before the first. */
export const undoReceipt = (
  op: OpPath,
  ctx: OpContext,
  id: string,
  segment = false,
): Effect.Effect<ReceiptView, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const receipt = yield* ports.receipts.get(id)
    if (!receipt) return yield* fail(op, "rejected", `no receipt ${id}`)
    if ((ctx.surface !== "http" || ctx.conversation !== undefined) && !sameWriter(receipt, ctx))
      return yield* fail(op, "denied", `receipt ${id} was left by another writer: only the player undoes it`)
    if (receipt.undoneAt !== undefined) return yield* fail(op, "conflict", `receipt ${id} was undone already`)
    const target: TargetRef = { kind: receipt.targetKind, id: receipt.targetId }
    const state = yield* ports.targets.read(target)
    if (!state) return yield* fail(op, "conflict", `${nameOf(target)} is gone`)
    const undo = [receipt]
    if (segment && receipt.conversation !== undefined) {
      const history = yield* ports.receipts.list({ target, limit: RECEIPTS_PER_TARGET })
      const index = history.findIndex((r) => r.id === id)
      if (index < 0) return yield* fail(op, "conflict", "receipt expired")
      for (const older of history.slice(index + 1)) {
        if (
          older.conversation !== receipt.conversation ||
          older.undoneAt !== undefined ||
          older.afterHash !== undo.at(-1)!.beforeHash
        )
          break
        undo.push(older)
      }
    }
    const before = yield* ports.blob(undo.at(-1)!.beforeHash),
      after = yield* ports.blob(receipt.afterHash)
    if (before === undefined || after === undefined) return yield* fail(op, "unavailable", "missing receipt values")
    const merged = mergeTarget(target.kind, after, state.value, before)
    if (!merged.ok)
      return yield* fail(
        op,
        "conflict",
        `${nameOf(target)} has changed since this write: ${merged.conflicts.map((c) => c.path).join(", ")}`,
      )
    yield* guarded(op, ctx, target, merged.value, state.value)
    const checked = yield* checkTarget(ports, target, merged.value, ctx.player)
    if (checked.problems.length || checked.value === undefined)
      return yield* fail(
        op,
        "rejected",
        `undoing it would leave ${nameOf(target)} broken: ${checked.problems.join("; ")}`,
      )
    const at = yield* Clock.currentTimeMillis
    yield* ports.targets
      .write({
        target,
        expect: snapshotHash(state.value),
        value: normalizedAsset(target.kind, checked.value),
        mark: { undo, at },
      })
      .pipe(Effect.mapError(refusedAs(op, target)))
    return {
      receipt: { ...receipt, undoneAt: at },
      changes: diffTarget(target.kind, before, after),
      standing: "undone" as const,
    }
  })
