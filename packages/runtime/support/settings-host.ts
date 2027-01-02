// A host's writable settings held in memory (runtime catalog/writes.ts `WritePorts`): agent deltas, the providers as
// stored (keys, headers and proxies included, which no port lends), the hats, packs, personas and cards, the blob store a
// receipt keeps both values in, the receipts and the drafts. What the server's SQLite does (server sqlite-writes.ts), so
// the scenarios run on both: a write lands only while its target stands where it was read, a target keeps its newest
// receipts, a draft made outside any conversation is one of the newest few kept. `manual` is the player's own hand on a
// setting (the settings page), which leaves no receipt.
import { Effect, type Schema } from "effect"
import type { Names } from "@effect-tavern/provider/src/names.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { BUILTIN_AGENTS, deltaProblems, resolveAgents, type AgentDeltas } from "../src/agents/index.ts"
import type { ObjectId } from "../src/ids.ts"
import { normalizedAsset } from "../src/storage.ts"
import { mergeProviderFace, providerFace, providerFacts } from "../src/catalog/provider-face.ts"
import { snapshotHash, type MutationReceipt, type TargetRef } from "../src/catalog/receipt.ts"
import {
  LOOSE_DRAFTS,
  RECEIPTS_PER_TARGET,
  STEPS_PER_DRAFT,
  TargetRefused,
  type CardDraft,
  type ListedKind,
  type TargetState,
  type TargetWrite,
  type WritePorts,
} from "../src/catalog/writes.ts"

type Json = Schema.Json
type Stored = Provider | Json

export interface SettingsSeed {
  readonly agents?: AgentDeltas
  readonly providers?: readonly Provider[]
  readonly hats?: readonly Json[]
  readonly packs?: readonly Json[]
  readonly personas?: readonly Json[]
  readonly cards?: readonly Json[]
  /** The MCP servers a role may be granted, each with the tools it lists. */
  readonly externalTools?: Readonly<Record<string, readonly string[]>>
  readonly testProvider?: WritePorts["testProvider"]
  /** The model directory `config.read` reads claims from. */
  readonly names?: Names
}

export const settingsHost = (seed: SettingsSeed = {}) => {
  // A built-in is addressable before the player has saved a delta for it.
  const agents = new Map(Object.entries(seed.agents ?? {}))
  for (const { id } of BUILTIN_AGENTS) if (!agents.has(id)) agents.set(id, {})
  const tables: Record<TargetRef["kind"], Map<string, Stored>> = {
    agent: agents,
    provider: new Map((seed.providers ?? []).map((p) => [p.id, p])),
    hat: new Map((seed.hats ?? []).map((h) => [(h as { id: string }).id, h])),
    pack: new Map((seed.packs ?? []).map((h) => [(h as { id: string }).id, h])),
    persona: new Map((seed.personas ?? []).map((h) => [(h as { id: string }).id, h])),
    card: new Map((seed.cards ?? []).map((h) => [(h as { id: string }).id, h])),
  }
  const blobs = new Map<ObjectId, Json>()
  let receipts: MutationReceipt[] = []
  let drafts: CardDraft[] = []
  const history = new Map<string, (CardDraft & { seq: number })[]>()
  const opened = (id: string, card: string, at: number) => {
    history.delete(id)
    drafts = drafts.map((d) => (d.id === id ? { ...d, openedAt: at, openedCard: card } : d))
  }
  const state = (t: TargetRef): TargetState | undefined => {
    const row = tables[t.kind].get(t.id)
    if (!row) return undefined
    return t.kind === "provider"
      ? { value: providerFace(row as Provider), facts: providerFacts(row as Provider) }
      : { value: normalizedAsset(t.kind, row) }
  }
  const put = (t: TargetRef, value: Json) => {
    if (t.kind === "provider")
      tables.provider.set(t.id, mergeProviderFace(tables.provider.get(t.id) as Provider, value))
    else tables[t.kind].set(t.id, value)
  }
  const keep = (value: Json) => blobs.set(snapshotHash(value), value)
  /** Every write or none: each target must still stand where its write found it. */
  const land = (writes: readonly TargetWrite[]) =>
    Effect.suspend(() => {
      for (const { target, expect } of writes) {
        const now = state(target)
        if (!now || snapshotHash(now.value) !== expect)
          return Effect.fail(new TargetRefused({ target, ...(now && { revision: snapshotHash(now.value) }) }))
      }
      for (const w of writes) {
        if ("hold" in w.mark) continue
        put(w.target, w.value)
        if ("issue" in w.mark) {
          if (w.opening) opened(w.opening.id, w.target.id, w.mark.issue.createdAt)
          keep(w.mark.before)
          keep(w.value)
          const r = w.mark.issue
          receipts = [r, ...receipts]
          const mine = receipts.filter((x) => x.targetKind === r.targetKind && x.targetId === r.targetId)
          const gone = new Set(mine.slice(RECEIPTS_PER_TARGET).map((x) => x.id))
          receipts = receipts.filter((x) => !gone.has(x.id))
        } else {
          const { undo, at } = w.mark
          receipts = receipts.map((r) => (undo.some((item) => item.id === r.id) ? { ...r, undoneAt: at } : r))
        }
      }
      return Effect.void
    })
  const ports: WritePorts = {
    roleProblems: (id, delta) =>
      Effect.sync(() =>
        deltaProblems(resolveAgents(Object.fromEntries(agents))[id], delta, {
          models: (provider) => (tables.provider.get(provider) as Provider | undefined)?.models.map((m) => m.id),
          hat: (hat) => tables.hat.has(hat),
          externalTools: (server) => seed.externalTools?.[server],
        }),
      ),
    ...(seed.testProvider && { testProvider: seed.testProvider }),
    targets: {
      read: (t) => Effect.sync(() => state(t)),
      list: (kind: ListedKind) =>
        Effect.sync(() => [...tables[kind].keys()].sort().map((id) => ({ id, ...state({ kind, id })! }))),
      write: (w) => land([w]),
      writeAll: land,
    },
    blob: (hash) => Effect.sync(() => blobs.get(hash)),
    receipts: {
      get: (id) => Effect.sync(() => receipts.find((r) => r.id === id)),
      list: ({ conversation, target, limit = 50 }) =>
        Effect.sync(() =>
          receipts
            .filter(
              (r) =>
                (conversation === undefined || r.conversation === conversation) &&
                (!target || (r.targetKind === target.kind && r.targetId === target.id)),
            )
            .slice(0, limit),
        ),
    },
    drafts: {
      steps: (id) => Effect.succeed(history.get(id) ?? []),
      put: (draft, card, base, prior) =>
        Effect.sync(() => {
          if (base !== undefined) keep(base)
          if (prior) {
            const list = history.get(prior.id) ?? []
            history.set(draft.id, [{ ...prior, seq: (list[0]?.seq ?? 0) + 1 }, ...list].slice(0, STEPS_PER_DRAFT))
            history.delete(prior.id)
            drafts = drafts.filter((d) => d.id !== prior.id)
          }
          keep(card)
          drafts = [draft, ...drafts]
          const loose = new Set(drafts.filter((d) => d.conversation === undefined).slice(LOOSE_DRAFTS))
          drafts = drafts.filter((d) => !loose.has(d))
        }),
      get: (id) => Effect.sync(() => drafts.find((d) => d.id === id)),
      list: ({ conversation, limit = 50 }) =>
        Effect.sync(() =>
          drafts.filter((d) => conversation === undefined || d.conversation === conversation).slice(0, limit),
        ),
      discard: (id) =>
        Effect.sync(() => {
          const had = drafts.length
          drafts = drafts.filter((d) => d.id !== id)
          return drafts.length < had
        }),
    },
  }
  return {
    ports,
    /** The seeded directory, as a host lends it beside its writes (`OpPorts.modelNames`). */
    modelNames: () => seed.names ?? {},
    /** The player's own hand on a setting, as the settings page writes it: no receipt. */
    manual: (t: TargetRef, value: Json) => put(t, value),
    /** A target's value as stored (a provider whole, its key reference with it). */
    stored: (t: TargetRef): unknown => tables[t.kind].get(t.id),
    /** A new card on the shelf (the host's install). */
    install: (card: Json, draft?: CardDraft, at = 0) =>
      Effect.sync(() => {
        let id = (card as { id: string }).id
        while (tables.card.has(id)) id = `card-${crypto.randomUUID().slice(0, 8)}`
        tables.card.set(id, { ...(card as object), id })
        if (draft) opened(draft.id, id, at)
        return id
      }),
  }
}
export type SettingsHost = ReturnType<typeof settingsHost>
