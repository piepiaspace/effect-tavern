// The write mechanism (M3): every write through the catalog lands here, the same from every surface. A target (receipt.ts
// `TargetRef`) is read as its value (its face: for a provider, everything but its key, its headers and its proxy, which
// no port lends); its revision on the catalog is that value's hash. A write names the revision it was decided on and,
// change by change, what it found and what it leaves; the credential guard reads both full snapshots;
// the value it would leave is checked as its kind (a routing pair names a model a provider lists, a hat's name is its
// own, a card passes the shelf's gate); then the host lands it, the receipt and both values in its blob store in one
// transaction, refusing it when the target moved meanwhile (`WritePorts.targets.write`). An undo is the same write
// backwards, allowed only while the target still stands where the receipt left it. Browser-safe.
import { Clock, Effect, Option, Schema, Struct } from "effect"
import { Provider } from "@effect-tavern/provider/src/providers.ts"
import { validateCard } from "../author.ts"
import { CapabilityError, capabilityOf, CodeSandbox, type OpPath } from "../capabilities/env.ts"
import { Hat, hatToolProblem } from "../fragment.ts"
import { ObjectId, StoryId } from "../ids.ts"
import { decodeStoredLayer } from "../layer.ts"
import { Name } from "../names.ts"
import { Routing } from "../session.ts"
import type { OpContext } from "./op.ts"
import { Surface } from "./op.ts"
import {
  assertNoCredentialOverlap,
  diffValues,
  JsonPointer,
  putAt,
  ROUTING_ID,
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
  readonly mark:
    | { readonly issue: MutationReceipt; readonly before: Schema.Json }
    | { readonly undo: string; readonly at: number }
}

/** The host refused a write because the target no longer stands where it was read (`revision`: where it stands now;
 *  none: it is gone), or because its own gate refused the value (`problem`). Nothing was written. */
export class TargetRefused extends Schema.TaggedError<TargetRefused>()("tavern/TargetRefused", {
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
  base: Schema.optionalKey(Schema.Struct({ card: Schema.String, revision: ObjectId })),
  surface: Surface,
  conversation: Schema.optionalKey(StoryId),
  callId: Schema.optionalKey(Schema.String),
  createdAt: Schema.Int,
  openedAt: Schema.optionalKey(Schema.Int),
  openedCard: Schema.optionalKey(Schema.String),
})
export type CardDraft = typeof CardDraft.Type

/** The kinds a list reads (routing is one row; cards are the shelf's, read one by one). */
export type ListedKind = Exclude<TargetKind, "routing" | "card">

/** The host's writable stores, lent to the catalog per call (op.ts `OpPorts.writes`). No port reads a secret. */
export interface WritePorts {
  readonly mediaPaths?: (id: string) => Effect.Effect<readonly string[]>
  readonly targets: {
    readonly read: (target: TargetRef) => Effect.Effect<TargetState | undefined>
    readonly list: (kind: ListedKind) => Effect.Effect<readonly (TargetState & { readonly id: string })[]>
    readonly write: (write: TargetWrite) => Effect.Effect<void, TargetRefused>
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
    /** Kept with the card's body (stored under `draft.hash`). */
    readonly put: (draft: CardDraft, card: Schema.Json) => Effect.Effect<void>
    readonly get: (id: string) => Effect.Effect<CardDraft | undefined>
    readonly list: (query: {
      readonly conversation?: StoryId
      readonly limit?: number
    }) => Effect.Effect<readonly CardDraft[]>
    /** Marked opened as `card` at `at`. */
    readonly opened: (id: string, card: string, at: number) => Effect.Effect<void>
    /** Thrown away by the player; false when there was none. */
    readonly discard: (id: string) => Effect.Effect<boolean>
  }
}

/** How many receipts a target keeps, newest first: an older one falls off with the values it held. */
export const RECEIPTS_PER_TARGET = 32
/** How many drafts made outside any conversation (MCP, the SDK) are kept; a conversation's go with it. */
export const LOOSE_DRAFTS = 32

const fail = (op: OpPath, code: CapabilityError["code"], message: string) =>
  new CapabilityError({ capability: capabilityOf(op), code, message: `${op}: ${message}` })

/** The ports, or the call is unavailable on this host. */
export const writePorts = (op: OpPath, ctx: OpContext): Effect.Effect<WritePorts, CapabilityError> =>
  ctx.ports.writes
    ? Effect.succeed(ctx.ports.writes)
    : Effect.fail(fail(op, "unavailable", "this host lends no settings"))

const nameOf = (t: TargetRef) => (t.kind === "routing" ? "the routing" : `${t.kind} ${t.id}`)

/** A target's state; a missing one is refused, naming it. */
export const readTarget = (op: OpPath, ports: WritePorts, target: TargetRef) =>
  Effect.flatMap(ports.targets.read(target), (state) =>
    state ? Effect.succeed(state) : Effect.fail(fail(op, "rejected", `no ${nameOf(target)}`)),
  )

// ── Faces ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const HIDDEN = ["secret", "headers", "proxy"] as const
/** A provider as the catalog sees and writes it: every field but the key it names, its headers and its proxy, which
 *  are structurally absent (never masked: not there). */
export const ProviderFace = Provider.mapFields(Struct.omit(HIDDEN))
type StoredProvider = typeof Provider.Encoded
export const providerFace = (p: StoredProvider): Schema.Json => {
  const { secret: _s, headers: _h, proxy: _p, ...face } = p
  return face
}
/** What the face leaves out, as facts with no value in them. */
export const providerFacts = (p: StoredProvider): { readonly [k: string]: Schema.Json } => ({
  hasKey: p.secret !== undefined,
  headerNames: Object.keys(p.headers ?? {}),
  proxy: p.proxy === undefined ? "install" : p.proxy === false ? "none" : p.proxy === "system" ? "system" : "own",
})
/** A face written back over the stored provider: what it leaves out stays as stored. */
export const mergeProviderFace = (stored: StoredProvider, face: Schema.Json): StoredProvider => {
  const kept = Object.fromEntries(HIDDEN.filter((k) => stored[k] !== undefined).map((k) => [k, stored[k]]))
  return { ...(face as object), ...kept } as unknown as StoredProvider
}

// ── The check of a value as its kind ────────────────────────────────────────────────────────────────────────────────

const decodeWith =
  <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown> & Schema.ConstraintEncoder<unknown>>(
    schema: S,
  ) =>
  (value: Schema.Json): Schema.Json =>
    Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(value)) as Schema.Json
const decodeRouting = decodeWith(Routing)
const decodeHat = decodeWith(Hat)
const decodeProvider = decodeWith(ProviderFace)
const decodePersona = decodeWith(Schema.Struct({ id: Schema.String, name: Name, text: Schema.String }))

type RoutingValue = typeof Routing.Type
type Pair = { readonly provider: string; readonly model: string }
const pairsOf = (r: RoutingValue): Pair[] => {
  const staged: (Pair | undefined)[] = Object.values(r.stages ?? {})
  return [...(r.default ? [r.default] : []), ...staged.filter((p) => p !== undefined)]
}
const hatsOf = (r: RoutingValue): string[] => {
  const staged: (string | null | undefined)[] = Object.values(r.stageHats ?? {})
  return [...(r.hat ? [r.hat] : []), ...staged.filter((h) => typeof h === "string")]
}

/** `value` checked as a `target` of its kind and given back as it is to be stored (decoded and encoded again, so what
 *  is hashed is what is written): its id its own, its references standing (a routing pair's provider listing its model,
 *  its hats present; a provider's models still holding the routing's pairs; a hat's name no other hat's), a card
 *  through the shelf's gate. The reasons it fails, each a line. */
export const checkTarget = (
  ports: WritePorts,
  target: TargetRef,
  value: Schema.Json,
): Effect.Effect<{ readonly value?: Schema.Json; readonly problems: readonly string[] }> =>
  Effect.gen(function* () {
    const problems: string[] = []
    const decoded = (f: (v: Schema.Json) => Schema.Json): Schema.Json | undefined => {
      try {
        return f(value)
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e))
        return undefined
      }
    }
    const idOwn = (v: Schema.Json | undefined) => {
      const id = (v as { id?: unknown } | undefined)?.id
      if (v !== undefined && id !== target.id) problems.push(`its id is ${String(id)}, not ${target.id}`)
    }
    const routing = () =>
      Effect.map(ports.targets.read({ kind: "routing", id: ROUTING_ID }), (s) => (s?.value ?? {}) as RoutingValue)
    switch (target.kind) {
      case "routing": {
        const v = decoded(decodeRouting)
        if (!v) break
        const r = v as RoutingValue
        const pairs = pairsOf(r)
        const providers = yield* Effect.forEach(pairs, (pair) =>
          ports.targets.read({ kind: "provider", id: pair.provider }),
        )
        pairs.forEach((pair, i) => {
          const p = providers[i]
          const models = (p?.value as { models?: readonly { id: string }[] } | undefined)?.models
          if (!p) problems.push(`no provider ${pair.provider}`)
          else if (!models?.some((m) => m.id === pair.model))
            problems.push(`provider ${pair.provider} lists no model ${pair.model}`)
        })
        const hats = [...new Set(hatsOf(r))]
        const worn = yield* Effect.forEach(hats, (hat) => ports.targets.read({ kind: "hat", id: hat }))
        hats.forEach((hat, i) => {
          if (!worn[i]) problems.push(`no hat ${hat}`)
        })
        return { value: v, problems }
      }
      case "hat": {
        const v = decoded(decodeHat)
        idOwn(v)
        if (!v) break
        const hat = v as unknown as typeof Hat.Type
        const tool = hatToolProblem(hat)
        if (tool) problems.push(`its delivery tool: ${tool}`)
        const others = yield* ports.targets.list("hat")
        const name = hat.name.trim()
        if (name && others.some((o) => o.id !== target.id && (o.value as { name?: string }).name?.trim() === name))
          problems.push(`another hat is named ${hat.name}`)
        return { value: v, problems }
      }
      case "provider": {
        const v = decoded(decodeProvider)
        idOwn(v)
        if (!v) break
        const listed = new Set((v as { models: readonly { id: string }[] }).models.map((m) => m.id))
        const routed = yield* routing()
        for (const pair of pairsOf(routed))
          if (pair.provider === target.id && !listed.has(pair.model))
            problems.push(`the routing runs on ${pair.model}: change the routing before taking the model off`)
        return { value: v, problems }
      }
      case "pack": {
        const v = decoded((x) => decodeStoredLayer(x) as unknown as Schema.Json)
        idOwn(v)
        return { value: v, problems }
      }
      case "persona": {
        const v = decoded(decodePersona)
        idOwn(v)
        return { value: v, problems }
      }
      case "card": {
        const sandbox = yield* Effect.serviceOption(CodeSandbox)
        const { card, diagnostics } = validateCard(
          value,
          Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
        )
        for (const d of diagnostics.filter((d) => d.level === "error")) problems.push(`${d.path}: ${d.message}`)
        idOwn(card as unknown as Schema.Json | undefined)
        return { value: card as unknown as Schema.Json | undefined, problems }
      }
    }
    return { problems }
  })

// ── A write ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One place a write changes, as a caller names it: the value it found there (`from`; absent: nothing there, which
 *  `null` is not: null is a value a setting may hold) and the value it leaves (`to`; absent: taken out). The receipt
 *  keeps both whole values, so an undo puts back exactly what was there, absence included. A person asked to approve reads
 *  the write off these alone. */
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

/** A write that names one place twice, or a place and another inside it, would have its later change stand silently
 *  over the earlier: refused, naming the pair. */
export const overlapping = (op: OpPath, paths: readonly string[]) => {
  for (const [i, b] of paths.entries())
    for (const a of paths.slice(0, i)) {
      const [outer, inner] = b.startsWith(`${a}/`) ? [a, b] : [b, a]
      if (a === b)
        return Effect.fail(fail(op, "rejected", `${a || "the whole value"} is named twice: name each place once`))
      if (inner.startsWith(`${outer}/`))
        return Effect.fail(
          fail(
            op,
            "rejected",
            `${inner} lies inside ${outer || "the whole value"}, which this write also sets: set one of them`,
          ),
        )
    }
  return Effect.void
}

/** `changes` put on `current`; a path that cannot be walked is a rejection naming it. */
const applied = (op: OpPath, current: Schema.Json, changes: readonly { path: string; to?: Schema.Json }[]) =>
  Effect.try({
    try: () => changes.reduce<Schema.Json | undefined>((v, c) => putAt(v, c.path, c.to), current) ?? null,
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
    yield* overlapping(
      op,
      set.map((s) => s.path),
    )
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
      after: checked.value ?? after,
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
        `${nameOf(target)} changed meanwhile${e.revision ? ` (it stands at ${e.revision})` : " (it is gone)"}; read it again`,
      )

/** A planned write landed: the revision it names still the target's, each change finding what it says it finds, the
 *  credential guard, the kind's check, then the host's one transaction with the receipt. The receipt, what changed, and
 *  the revision the target stands at now. */
export const applyWrite = (
  op: OpPath,
  ctx: OpContext,
  write: PlannedWrite,
): Effect.Effect<{ receipt: MutationReceipt; changes: Change[]; revision: ObjectId }, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const { target, revision, changes, summary } = write
    yield* overlapping(
      op,
      changes.map((c) => c.path),
    )
    yield* assertNoCredentialOverlap(op, summary, undefined)
    const { value: current } = yield* readTarget(op, ports, target)
    const now = snapshotHash(current)
    if (now !== revision)
      return yield* fail(op, "conflict", `${nameOf(target)} stands at ${now}, not ${revision}: read it again`)
    const moved = changes.flatMap((c) => {
      const found = valueAt(current, c.path)
      const at = c.path || "the whole value"
      if (found === undefined) return c.from === undefined ? [] : [`${at} holds nothing: leave its from out`]
      if (c.from !== undefined && snapshotHash(found) === snapshotHash(c.from)) return []
      return [
        `${at} holds ${JSON.stringify(found)}${c.from === undefined ? "" : ", not what its from says"}: give that as its from`,
      ]
    })
    if (moved.length) return yield* fail(op, "rejected", moved.join("; "))
    const after = yield* applied(op, current, changes)
    yield* assertNoCredentialOverlap(op, after, current, target.kind === "provider")
    const checked = yield* checkTarget(ports, target, after)
    if (checked.problems.length || checked.value === undefined)
      return yield* fail(op, "rejected", checked.problems.join("; "))
    const value = checked.value
    const afterHash = snapshotHash(value)
    if (afterHash === now) return yield* fail(op, "rejected", "the write changes nothing")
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
    yield* ports.targets
      .write({ target, expect: now, value, mark: { issue: receipt, before: current } })
      .pipe(Effect.mapError(refusedAs(op, target)))
    return { receipt, changes: diffValues(current, value), revision: afterHash }
  })

/** A draft replaces the whole card. The display diff is not a patch: deleting adjacent array entries shifts indices. */
export const replaceTarget = (
  op: OpPath,
  ctx: OpContext,
  target: TargetRef,
  revision: ObjectId,
  value: Schema.Json,
  summary: string,
) =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const { value: current } = yield* readTarget(op, ports, target)
    return yield* applyWrite(op, ctx, { target, revision, changes: [{ path: "", from: current, to: value }], summary })
  })

/** A receipt as a client draws it: what it changed (off the two values it keeps) and whether it can be undone now. */
export const receiptView = (ports: WritePorts, receipt: MutationReceipt): Effect.Effect<ReceiptView> =>
  Effect.gen(function* () {
    const [before, after, state] = yield* Effect.all([
      ports.blob(receipt.beforeHash),
      ports.blob(receipt.afterHash),
      ports.targets.read({ kind: receipt.targetKind, id: receipt.targetId }),
    ])
    return { receipt, changes: diffValues(before, after), standing: undoStanding(receipt, state?.value) }
  })

/** A receipt undone: the target still where the write left it (a later hand edit is a conflict, never overwritten), the
 *  value before it checked again as its kind (what it named may be gone since), then put back in one transaction that
 *  marks the receipt. The receipt as it now stands. */
export const undoReceipt = (op: OpPath, ctx: OpContext, id: string): Effect.Effect<ReceiptView, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const receipt = yield* ports.receipts.get(id)
    if (!receipt) return yield* fail(op, "rejected", `no receipt ${id}`)
    const target: TargetRef = { kind: receipt.targetKind, id: receipt.targetId }
    const state = yield* ports.targets.read(target)
    const standing = undoStanding(receipt, state?.value)
    if (standing === "undone") return yield* fail(op, "conflict", `receipt ${id} was undone already`)
    if (standing === "conflict")
      return yield* fail(
        op,
        "conflict",
        state
          ? `${nameOf(target)} has changed since this write; undoing it would overwrite that, so it stands`
          : `${nameOf(target)} is gone`,
      )
    const before = yield* ports.blob(receipt.beforeHash)
    if (before === undefined) return yield* fail(op, "unavailable", `the value before receipt ${id} is not kept`)
    const checked = yield* checkTarget(ports, target, before)
    if (checked.problems.length)
      return yield* fail(
        op,
        "rejected",
        `undoing it would leave ${nameOf(target)} broken: ${checked.problems.join("; ")}`,
      )
    const at = yield* Clock.currentTimeMillis
    yield* ports.targets
      .write({ target, expect: receipt.afterHash, value: before, mark: { undo: id, at } })
      .pipe(Effect.mapError(refusedAs(op, target)))
    const undone = { ...receipt, undoneAt: at }
    const after = yield* ports.blob(receipt.afterHash)
    return { receipt: undone, changes: diffValues(before, after), standing: "undone" as const }
  })
