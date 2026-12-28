// The write mechanism (M3): every write through the catalog lands here, the same from every surface. A target (receipt.ts
// `TargetRef`) is read as its value (its face: for a provider, everything but its key, its headers and its proxy, which
// no port lends); its revision on the catalog is that value's hash. A write names the revision it was decided on and,
// change by change, what it found and what it leaves; the credential guard reads both full snapshots;
// the value it would leave is checked as its kind (an agent pair names a model a provider lists, a hat's name is its
// own, a card passes the shelf's gate); then the host lands it, the receipt and both values in its blob store in one
// transaction, refusing it when the target moved meanwhile (`WritePorts.targets.write`). An undo is the same write
// backwards, merged over subsequent independent edits. Browser-safe.
import { Clock, Effect, Option, Schema, Struct } from "effect"
import { mask } from "@effect-tavern/provider/src/fault.ts"
import { Provider } from "@effect-tavern/provider/src/providers.ts"
import { normalize, plan as planUrl, type Format } from "@effect-tavern/provider/src/url.ts"
import { validateCard } from "../author.ts"
import { CapabilityError, capabilityOf, CodeSandbox, type OpPath } from "../capabilities/env.ts"
import { Hat, hatToolProblem } from "../fragment.ts"
import { ObjectId, StoryId } from "../ids.ts"
import { decodeStoredLayer } from "../layer.ts"
import { Name } from "../names.ts"
import { AgentDelta } from "../agents/definition.ts"
import { sameValue } from "../same.ts"
import { normalizedAsset } from "../storage.ts"
import { threeWayMerge } from "./merge.ts"
import type { OpContext } from "./op.ts"
import { Surface } from "./op.ts"
import {
  assertNoCredentialOverlap,
  diffValues,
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

// ── Faces ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const HIDDEN = ["endpoints", "secret", "headers", "proxy"] as const
const FORMATS = ["anthropic", "openai-compatible", "gemini"] as const satisfies readonly Format[]
/** A provider as the catalog sees and writes it: connection settings (endpoints, secret, headers, proxy) are absent. */
export const ProviderFace = Provider.mapFields(Struct.omit(HIDDEN))
type StoredProvider = typeof Provider.Encoded
export const providerFace = (p: StoredProvider): Schema.Json => normalizedAsset("provider", p)
const endpointFact = (format: Format, ep: { readonly url: string; readonly exactPrefix?: boolean }): Schema.Json => {
  const base = { url: mask(ep.url), ...(ep.exactPrefix ? { exactPrefix: true } : {}) }
  try {
    const planned = planUrl(format, normalize(format, ep.url, ep.exactPrefix ? "exact-prefix" : "infer"))
    return { ...base, request: mask(planned.generate), models: mask(planned.models) }
  } catch (e) {
    return { ...base, error: mask(e instanceof Error ? e.message : String(e)) }
  }
}
/** Read-only connection facts for a provider: never exposes keys, header values, or proxy URLs. */
export const providerFacts = (p: StoredProvider): { readonly [k: string]: Schema.Json } => ({
  hasKey: p.secret !== undefined,
  headerNames: Object.keys(p.headers ?? {}),
  proxy: p.proxy === undefined ? "install" : p.proxy === false ? "none" : p.proxy === "system" ? "system" : "own",
  defaultFormat: p.defaultFormat,
  endpoints: Object.fromEntries(
    FORMATS.flatMap((f) => (p.endpoints[f] ? [[f, endpointFact(f, p.endpoints[f])] as const] : [])),
  ),
  modelFormats: Object.fromEntries(p.models.map((m) => [m.id, m.format ?? p.defaultFormat])),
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
const decodeAgent = decodeWith(AgentDelta)
const decodeHat = decodeWith(Hat)
const decodeProvider = decodeWith(ProviderFace)
const decodePersona = decodeWith(Schema.Struct({ id: Schema.String, name: Name, text: Schema.String }))

/** `value` checked as a `target` of its kind and given back as it is to be stored (decoded and encoded again, so what
 *  is hashed is what is written): its id its own, its references standing (a role's settings all things its role and the
 *  library have, the ones only the player may change left as they were; a provider's models still holding agents' pairs; a hat's name no other hat's), a card
 *  through the shelf's gate. The reasons it fails, each a line. */
export const checkTarget = (ports: WritePorts, target: TargetRef, value: Schema.Json) =>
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
    switch (target.kind) {
      case "agent": {
        const v = decoded(decodeAgent)
        if (!v) break
        // Compare the resulting values even for root replacements, nested pointers and undo.
        const prior = (yield* ports.targets.read(target))?.value as AgentDelta | undefined
        const next = v as AgentDelta
        if (!sameValue(prior?.externalMcp, next.externalMcp)) problems.push("only the player may change externalMcp")
        problems.push(...(yield* ports.roleProblems(target.id, next)))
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
        const next = v as unknown as typeof ProviderFace.Type
        const listed = new Set(next.models.map((m) => m.id))
        for (const { id, value } of yield* ports.targets.list("agent")) {
          const pair = (value as AgentDelta).model
          if (pair?.provider === target.id && !listed.has(pair.model))
            problems.push(`agent ${id} runs on ${pair.model}: change the agent before taking the model off`)
        }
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
        `${nameOf(target)} changed meanwhile${e.revision ? ` (it stands at ${e.revision})` : " (it is gone)"}; read it again`,
      )

/** A planned write landed: the revision it names still the target's, each change finding what it says it finds, the
 *  credential guard, the kind's check, then the host's one transaction with the receipt. The receipt, what changed, and
 *  the revision the target stands at now. */
export const applyWrite = (
  op: OpPath,
  ctx: OpContext,
  write: PlannedWrite,
  opening?: CardDraft,
): Effect.Effect<{ receipt: MutationReceipt; changes: Change[]; revision: ObjectId }, CapabilityError> =>
  Effect.gen(function* () {
    const ports = yield* writePorts(op, ctx)
    const { target, revision, changes, summary } = write
    yield* assertNoCredentialOverlap(op, summary, undefined)
    const { value: current } = yield* readTarget(op, ports, target)
    const now = snapshotHash(current)
    if (now !== revision)
      return yield* fail(op, "conflict", `${nameOf(target)} stands at ${now}, not ${revision}: read it again`)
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
    if (moved.length) return yield* fail(op, "rejected", moved.join("; "))
    yield* assertNoCredentialOverlap(op, after, current, target.kind === "provider")
    const checked = yield* checkTarget(ports, target, after)
    if (checked.problems.length || checked.value === undefined)
      return yield* fail(op, "rejected", checked.problems.join("; "))
    const value = normalizedAsset(target.kind, checked.value)
    const afterHash = snapshotHash(value)
    if (!opening && afterHash === now) return yield* fail(op, "rejected", "the write changes nothing")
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
      .write({ target, expect: now, value, ...(opening && { opening }), mark: { issue: receipt, before: current } })
      .pipe(Effect.mapError(refusedAs(op, target)))
    return { receipt, changes: diffValues(current, value), revision: afterHash }
  })

/** A receipt as a client draws it: what it changed (off the two values it keeps) and whether it can be undone now. */
export const receiptView = (ports: WritePorts, receipt: MutationReceipt): Effect.Effect<ReceiptView> =>
  Effect.gen(function* () {
    const [before, after, state] = yield* Effect.all([
      ports.blob(receipt.beforeHash),
      ports.blob(receipt.afterHash),
      ports.targets.read({ kind: receipt.targetKind, id: receipt.targetId }),
    ])
    return { receipt, changes: diffValues(before, after), standing: undoStanding(receipt, state?.value, before, after) }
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
    const merged = threeWayMerge(after, state.value, before)
    if (!merged.ok)
      return yield* fail(
        op,
        "conflict",
        `${nameOf(target)} has changed since this write: ${merged.conflicts.map((c) => c.path).join(", ")}`,
      )
    yield* assertNoCredentialOverlap(op, merged.value, state.value, target.kind === "provider")
    const checked = yield* checkTarget(ports, target, merged.value)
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
    return { receipt: { ...receipt, undoneAt: at }, changes: diffValues(before, after), standing: "undone" as const }
  })
