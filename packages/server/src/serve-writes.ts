import { CardId, HatId, PackId, PersonaId } from "@effect-tavern/runtime/src/ids.ts"
import { CheckpointKind } from "@effect-tavern/runtime/src/storage.ts"
// The catalog's writes for the player's own hands (#352 M3): the receipts a write left, listed by conversation or by
// target and undone without a model, and the card drafts a model or an outside agent made, read whole, opened in the
// workshop or thrown away. Every door runs the catalog's own mechanism (runtime catalog/writes.ts, drafts.ts) with the
// owner's hands on the host's ports: "open in workshop" is this host action, never a catalog operation, so no caller
// but the player puts a draft on the shelf. A new card opens under its own id, or a fresh one when the shelf now holds
// a card of that id; an edit opens over the card it was drafted from under a receipt, merging independent changes.
import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import { CapabilityError, CodeSandbox } from "@effect-tavern/runtime/src/capabilities/env.ts"
import type { CardDraft } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { draftView, openDraft } from "@effect-tavern/runtime/src/catalog/drafts.ts"
import type { OpContext } from "@effect-tavern/runtime/src/catalog/op.ts"
import { ROUTING_ID, TargetKind, type TargetRef } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import {
  receiptView,
  undoReceipt,
  writePorts,
  type TargetState,
  type WritePorts,
} from "@effect-tavern/runtime/src/catalog/writes.ts"
import { type ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect, Schema } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { InvalidRequest, Refused } from "./errors.ts"
import { routeId } from "./request-input.ts"
import type { Library } from "./library.ts"

type Reply = <A>(f: () => A | Promise<A>, status?: number) => Effect.Effect<A | HttpServerResponse.HttpServerResponse>

/** `kind/id`, or `routing` alone, as a query names a target. */
const targetOf = (raw: string): TargetRef => {
  const at = raw.indexOf("/")
  const kind = at < 0 ? raw : raw.slice(0, at)
  const id = at < 0 ? ROUTING_ID : raw.slice(at + 1)
  if (!Schema.is(TargetKind)(kind) || (kind === "routing") !== (id === ROUTING_ID) || !id)
    throw new InvalidRequest({ message: `target ${raw}: kind/id (${TargetKind.literals.join(", ")}), or routing` })
  return { kind, id }
}
const conversationOf = (raw: string | undefined) => {
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Schema.is(StoryId)(n)) throw new InvalidRequest({ message: `conversation ${raw}: not a conversation id` })
  return n
}
const notFound = (message: string) => HttpServerResponse.jsonUnsafe({ code: "not-found", message }, { status: 404 })

/** The writes as the library's owner works them, each a promise (the doors here, the command line in-process). */
const ownerWrites = (lib: Pick<Library, "ports" | "cards" | "sandbox" | "outside" | "writeBlobs">) => {
  const ctx: OpContext = { surface: "http", ports: lib.ports }
  const run = <A>(e: Effect.Effect<A, CapabilityError>) =>
    Effect.runPromise(lib.sandbox ? Effect.provideService(e, CodeSandbox, lib.sandbox) : e)
  const ports = () => writePorts("receipts.list", ctx)
  /** A new card onto the shelf as the workshop's: under a fresh id when its own is taken now. */
  const install = (card: Schema.Json, draft: CardDraft, at: number) =>
    Effect.try({
      try: () => {
        try {
          return lib.cards.install(card, { via: "workshop" }, { draft, at }).id
        } catch (e) {
          if (!(e instanceof Refused && e.code === "card-exists")) throw e
          let id: string
          do id = `card-${crypto.randomUUID().slice(0, 8)}`
          while (lib.cards.list().some((c) => c.id === id))
          return lib.cards.install({ ...(card as object), id }, { via: "workshop" }, { draft, at }).id
        }
      },
      catch: (e) =>
        new CapabilityError({
          capability: "cards",
          code: "rejected",
          message: e instanceof Error ? e.message : String(e),
        }),
    })
  return {
    receipts: (query: { conversation?: string; target?: string }) =>
      run(
        Effect.gen(function* () {
          const p = yield* ports()
          const conversation = conversationOf(query.conversation)
          const found = yield* p.receipts.list({
            ...(conversation !== undefined && { conversation }),
            ...(query.target !== undefined && { target: targetOf(query.target) }),
            limit: 100,
          })
          if (!found.length) return { receipts: [] }
          // Pre-fetch every unique before/after blob in ONE query and deduplicate target reads per request.
          const hashes = new Set<ObjectId>()
          for (const r of found) {
            hashes.add(r.beforeHash)
            hashes.add(r.afterHash)
          }
          const rawBlobs = lib.writeBlobs([...hashes])
          const parsedBlobs = new Map<ObjectId, Schema.Json>()
          for (const [h, body] of rawBlobs) parsedBlobs.set(h, JSON.parse(body) as Schema.Json)
          const targetCache = new Map<string, TargetState | undefined>()
          const batched: WritePorts = {
            ...p,
            blob: (h) => Effect.succeed(parsedBlobs.get(h)),
            targets: {
              ...p.targets,
              read: (t) => {
                const key = `${t.kind}:${t.id}`
                if (targetCache.has(key)) return Effect.succeed(targetCache.get(key))
                return Effect.map(p.targets.read(t), (state) => {
                  targetCache.set(key, state)
                  return state
                })
              },
            },
          }
          return { receipts: yield* Effect.forEach(found, (r) => receiptView(batched, r)) }
        }),
      ),
    receipt: (id: string) =>
      run(
        Effect.gen(function* () {
          const p = yield* ports()
          const found = yield* p.receipts.get(id)
          return found && (yield* receiptView(p, found))
        }),
      ),
    undo: (id: string, segment = false) =>
      run(
        undoReceipt("receipts.undo", ctx, id, segment).pipe(
          Effect.tap(({ receipt }) => lib.outside.live.announce([{ kind: receipt.targetKind, id: receipt.targetId }])),
        ),
      ),
    drafts: (query: { conversation?: string }) =>
      run(
        Effect.gen(function* () {
          const conversation = conversationOf(query.conversation)
          const p = yield* ports()
          return { drafts: yield* p.drafts.list({ ...(conversation !== undefined && { conversation }), limit: 100 }) }
        }),
      ),
    draft: (id: string) => run(draftView(ctx, id)),
    open: (id: string) =>
      run(
        openDraft(ctx, id, install).pipe(
          Effect.tap(({ card }) => lib.outside.live.announce([{ kind: "card", id: card }])),
        ),
      ),
    discard: (id: string) =>
      run(
        Effect.gen(function* () {
          const { drafts } = yield* ports()
          if (yield* drafts.discard(id)) return true
          if (yield* drafts.get(id))
            return yield* Effect.fail(
              new CapabilityError({
                capability: "cards",
                code: "conflict",
                message: "The draft has already been opened.",
              }),
            )
          return false
        }),
      ),
  }
}

export const writesDoors = (lib: Library, reply: Reply) => {
  const w = ownerWrites(lib)
  return HttpApiBuilder.group(TavernApi, "writes", (h) =>
    h
      .handle("receipts", ({ query }) => reply(() => w.receipts(query)))
      .handle("receipt", ({ params }) =>
        reply(async () => (await w.receipt(params.id)) ?? notFound(`no receipt ${params.id}`)),
      )
      .handle("undo", ({ params }) => reply(() => w.undo(params.id)))
      .handle("undoSegment", ({ params }) => reply(() => w.undo(params.id, true)))
      .handle("drafts", ({ query }) => reply(() => w.drafts(query)))
      .handle("draft", ({ params }) =>
        reply(async () => (await w.draft(params.id)) ?? notFound(`no draft ${params.id}`)),
      )
      .handle("openDraft", ({ params }) => reply(() => w.open(params.id)))
      .handle("discardDraft", ({ params }) =>
        reply(async () => ((await w.discard(params.id)) ? { ok: true as const } : notFound(`no draft ${params.id}`))),
      ),
  )
}

export const checkpointDoors = (lib: Library, reply: Reply) => {
  const checkpointTarget = (rawKind: string, rawId: string) => {
    if (!Schema.is(CheckpointKind)(rawKind)) throw new InvalidRequest({ message: "Invalid checkpoint kind" })
    const id = routeId(
      { card: CardId, pack: PackId, hat: HatId, persona: PersonaId }[rawKind],
      rawId,
      { card: lib.cards.list, pack: lib.packs.list, hat: lib.hats.list, persona: lib.personas.list }[rawKind],
    )
    return { kind: rawKind, id }
  }

  const target = (p: { kind: string; id: string }) => {
    const { kind, id } = checkpointTarget(p.kind, p.id)
    return [kind, id] as const
  }
  const cp = lib.checkpoints
  return HttpApiBuilder.group(TavernApi, "checkpoints", (h) =>
    h
      .handle("anchors", ({ params }) => reply(() => cp.anchors(...target(params))))
      .handle("anchor", ({ params }) => reply(() => cp.anchor(...target(params), params.anchor)))
      .handle("createAnchor", ({ params, payload }) =>
        reply(() => cp.createAnchor(...target(params), payload.name, payload.rev)),
      )
      .handle("renameAnchor", ({ params, payload }) =>
        reply(() => cp.renameAnchor(...target(params), params.anchor, payload.name)),
      )
      .handle("deleteAnchor", ({ params }) => reply(() => cp.deleteAnchor(...target(params), params.anchor)))
      .handle("restoreAnchor", ({ params, payload }) =>
        reply(() => cp.restoreAnchor(...target(params), params.anchor, payload.rev)),
      )
      .handle("get", ({ params }) =>
        reply(() => {
          const { kind, id } = checkpointTarget(params.kind, params.id)
          return lib.checkpoints.get(kind, id)
        }),
      )
      .handle("mutate", ({ params, payload }) =>
        reply(() => {
          const { kind, id } = checkpointTarget(params.kind, params.id)
          return lib.checkpoints.mutate(kind, id, payload)
        }),
      ),
  )
}
