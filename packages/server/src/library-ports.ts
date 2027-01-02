// What the catalog's operations may read and write on this host, lent per call (runtime catalog/op.ts `OpPorts`): the
// shelf as listed, a shelved card with the player's rows on it, as a new story of it would read them, and the request
// an opening or simulated scene would send as the Prompt Tree previews it (library-preview.ts); the settings and assets as the
// targets of a write, their receipts and the card drafts (sqlite-writes.ts), a card's write through the shelf so its
// prepared form follows. No port reads a secret.
import { ConnectionError, type Format, type Probe } from "@effect-tavern/provider"
import { CapabilityError } from "@effect-tavern/runtime/src/capabilities/env.ts"
import { Rejected } from "@effect-tavern/runtime/src/rejected.ts"
import { PAGES } from "@effect-tavern/runtime/src/catalog/docs-corpus.ts"
import type { ConversationPort, OpPorts } from "@effect-tavern/runtime/src/catalog/op.ts"
import { snapshotHash, type TargetRef } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { TargetRefused, type TargetWrite, type WritePorts } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Rows } from "@effect-tavern/runtime/src/layer.ts"
import { Effect } from "effect"
import type { PreviewNarrateResult } from "@effect-tavern/runtime/src/preview.ts"
import { InvalidRequest, PreviewError } from "./errors.ts"
import { Refused, type Shelf } from "./shelf.ts"
import { TARGET_MOVED, type StoredTarget, type WriteStore } from "./sqlite-writes.ts"

type RoleProblems = (...args: Parameters<WritePorts["roleProblems"]>) => readonly string[]
type TestProvider = (
  id: string,
  model?: string,
  options?: { readonly format?: Format; readonly endpoint?: Format },
) => Promise<Probe[]>
const writePorts = (
  store: WriteStore,
  cards: Pick<Shelf, "catalogWrite" | "media">,
  roleProblems: RoleProblems,
  testProvider?: TestProvider,
): WritePorts => {
  const refused = (target: TargetRef) => {
    const now = store.read(target)
    return new TargetRefused({ target, ...(now && { revision: snapshotHash(now.state.value) }) })
  }
  /** Each write with its row as it stands, still what the write was decided on; then `land` puts them down together. */
  const landing = (
    writes: readonly TargetWrite[],
    land: (held: readonly { write: TargetWrite; stored: StoredTarget }[]) => void,
  ) =>
    Effect.suspend(() => {
      const held: { write: TargetWrite; stored: StoredTarget }[] = []
      for (const write of writes) {
        const stored = store.read(write.target)
        if (!stored || snapshotHash(stored.state.value) !== write.expect) return Effect.fail(refused(write.target))
        held.push({ write, stored })
      }
      try {
        land(held)
        return Effect.void
      } catch (e) {
        if (e instanceof InvalidRequest && e.message === TARGET_MOVED) {
          const moved = writes.find((w) => {
            const now = store.read(w.target)
            return !now || snapshotHash(now.state.value) !== w.expect
          })
          return Effect.fail(refused((moved ?? writes[0]).target))
        }
        if (e instanceof Refused || e instanceof InvalidRequest)
          return Effect.fail(new TargetRefused({ problem: e.message }))
        throw e
      }
    })
  return {
    mediaPaths: (id) => Effect.sync(() => cards.media(CardId.make(id)).map((m) => m.path)),
    roleProblems: (id, delta) => Effect.sync(() => roleProblems(id, delta)),
    ...(testProvider && {
      testProvider: ({ provider, model, format, endpoint }) =>
        Effect.tryPromise({
          try: () =>
            testProvider(
              provider,
              model,
              format !== undefined || endpoint !== undefined ? { format, endpoint } : undefined,
            ),
          catch: (e) =>
            new CapabilityError({
              capability: "config",
              code: e instanceof ConnectionError ? "rejected" : "model-fault",
              message: `config.testProvider: ${e instanceof Error ? e.message : String(e)}`,
            }),
        }),
    }),
    targets: {
      read: (t) => Effect.sync(() => store.read(t)?.state),
      list: (kind) => Effect.sync(() => store.list(kind)),
      write: (w) =>
        landing([w], (held) => {
          if (w.target.kind === "card") cards.catalogWrite(w.value, [held[0].stored.held, ...store.markSteps(w)])
          else store.land(held)
        }),
      writeAll: (writes) => landing(writes, store.land),
    },
    blob: (hash) => Effect.sync(() => store.blob(hash)),
    receipts: {
      get: (id) => Effect.sync(() => store.receipts.get(id)),
      list: (query) => Effect.sync(() => store.receipts.list(query)),
    },
    drafts: {
      put: (...args) =>
        Effect.try({
          try: () => store.drafts.put(...args),
          catch: (e) => {
            if (e instanceof InvalidRequest && e.message === TARGET_MOVED) return new TargetRefused({})
            throw e
          },
        }),
      steps: (id) => Effect.sync(() => store.drafts.steps(id)),
      get: (id) => Effect.sync(() => store.drafts.get(id)),
      list: (query) => Effect.sync(() => store.drafts.list(query)),
      discard: (id) => Effect.sync(() => store.drafts.del(id)),
    },
  }
}

export const catalogPorts = (
  cards: Pick<Shelf, "prepared" | "catalogWrite" | "media" | "index">,
  resolveRows: (card: Card, id: CardId) => { readonly rows: Rows },
  writes: WriteStore,
  preview: (request: unknown) => PreviewNarrateResult,
  roleProblems: RoleProblems,
  testProvider?: TestProvider,
  conversations?: ConversationPort,
  modelNames?: OpPorts["modelNames"],
): OpPorts => ({
  cards: {
    list: () => Effect.sync(() => cards.index()),
    preview: ({ card, candidate, input, opening, scene }) =>
      Effect.suspend(() => {
        try {
          return Effect.succeed(
            preview({
              facet: "card",
              cardId: card,
              ...(candidate !== undefined && { candidateCard: candidate }),
              input: { text: input },
              ...(opening !== undefined && { greetingIndex: opening }),
              ...(scene && { scene }),
            }),
          )
        } catch (e) {
          if (e instanceof PreviewError && e.code === "no-card") return Effect.succeed(undefined)
          if (e instanceof Rejected)
            return Effect.fail(
              new CapabilityError({ capability: "prompt", code: "rejected", message: "prompt.preview: " + e.message }),
            )
          throw e
        }
      }),
    read: (id) =>
      Effect.sync(() => {
        try {
          const { card } = cards.prepared(id)
          return { card, rows: resolveRows(card, id).rows }
        } catch (e) {
          if (e instanceof Refused && e.code === "no-card") return undefined
          throw e
        }
      }),
  },
  writes: writePorts(writes, cards, roleProblems, testProvider),
  ...(conversations && { conversations }),
  ...(modelNames && { modelNames }),
  pages: PAGES,
})
