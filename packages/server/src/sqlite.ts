// The install's library: one SQLite file through `bun:sqlite` (or the app's Go library behind the same Database shape),
// used as a document store: a row is an id and a JSON column. `openSqlite` opens it, walks it up to this program's
// version (sqlite-schema.ts) and composes the store from its parts, each its own module: the player's assets
// (sqlite-assets.ts), the shelf's cards (sqlite-cards.ts), the stories and their log trees (sqlite-stories.ts), the
// free chats and theirs (sqlite-chats.ts), the checkpoints and media pointers, the appearance, the model names, the calls,
// the evidence port and a view's one read. The install's settings stay here, a row or a named table each: secrets,
// providers, depots, agent roles, budget, network, decision, outside.
import { ExternalMcpId, type ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import type { DecisionProvider, DecisionTarget } from "@effect-tavern/provider/src/decision.ts"
import { DepotId, ModelId, ProviderId, SecretId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { DepotRow } from "@effect-tavern/runtime/src/library.ts"
import type { Provider, Secret } from "@effect-tavern/provider/src/providers.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { Database } from "bun:sqlite"
import { LibraryNewer, LibraryOlder, Refused } from "./errors.ts"
import { agentStores, revokedSteps, unboundSteps } from "./sqlite-agents.ts"
import { assetStores, named } from "./sqlite-assets.ts"
import { batch, run } from "./sqlite-batch.ts"
import { storyCalls } from "./sqlite-calls.ts"
import { cardStore } from "./sqlite-cards.ts"
import { chatStore } from "./sqlite-chats.ts"
import { checkpointStore } from "./sqlite-checkpoints.ts"
import { createSqliteConversationPort } from "./sqlite-chat-search.ts"
import { createSqliteContextPort } from "./sqlite-context.ts"
import { mediaPointers } from "./sqlite-media.ts"
import { nameStore } from "./sqlite-names.ts"
import { gcCollectSteps, gcFinishSteps, gcSteps, gcTargetCollector, parse, type Row } from "./sqlite-queries.ts"
import { baseline, isFlattenedV100, latest, upgrade, V100_SCHEMA_VERSION } from "./sqlite-schema.ts"
import { compact, storageStats, stripAttachments } from "./sqlite-storage.ts"
import { storyStore } from "./sqlite-stories.ts"
import { appearanceStore } from "./sqlite-themes.ts"
import { targetGoneSteps, writeStore } from "./sqlite-writes.ts"
import { revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { pickRows, viewRows, type PickRows, type ViewRows } from "./sqlite-view.ts"

/** Open the SQLite store after its host has claimed the file. A library stamped by a newer program (`user_version` past
 *  `latest`) is never opened, never downgraded. */
export const openSqlite = (file: string, onClose?: () => void) => {
  const db = new Database(file, { create: true, strict: true })
  try {
    const rawVersion = db.query<{ user_version: number }, []>("pragma user_version").get()!.user_version
    if (rawVersion > latest) throw new LibraryNewer({ version: rawVersion, supported: latest })
    if (rawVersion === 0) db.exec("pragma auto_vacuum=incremental")
    db.exec(
      "pragma journal_mode = wal; pragma synchronous = normal; pragma temp_store = memory; pragma busy_timeout = 5000; pragma foreign_keys = on;",
    )
    let version = rawVersion
    if (version === 1 && isFlattenedV100(db)) {
      db.exec(`pragma user_version = ${V100_SCHEMA_VERSION}`)
      version = V100_SCHEMA_VERSION
    }
    if (version > 0 && version < baseline) throw new LibraryOlder({ version, supported: baseline, file })
    upgrade(db, version)
  } catch (e) {
    db.close()
    throw e
  }
  let closed = false
  let configVer = 0
  const configVersion = () => configVer
  const bumpConfig = () => {
    configVer++
  }
  const q = (sql: string) => db.query(sql)
  const { checkpoints, media, released } = mediaPointers(db, checkpointStore(db))
  return {
    /** Monotonic version incremented on every config, asset, name-table or story-metadata write. SQLite stays the sole
     *  source of truth; readers tag cached projections with this counter and reload immediately when it advances. */
    configVersion,
    checkpoints,
    gc: (pages?: number) => void batch(db, gcSteps(pages)),
    storage: {
      stats: () => storageStats(db),
      strip: (options: Parameters<typeof stripAttachments>[1]) => stripAttachments(db, options),
      compact: () => compact(db),
    },
    media, // a card's bundle files as pointers (sqlite-media.ts); the bytes are the MediaCas's
    /** The file open: the one asked for, or this process's own when another process holds that one. */
    file,
    ...assetStores(db, bumpConfig),
    appearance: appearanceStore(db),
    externalMcp: {
      ...named<ExternalMcpServer>(db, "external_mcp", ExternalMcpId, bumpConfig),
      /** `revoke`: what roles were granted of it goes in the same write. */
      put: ({ id, name, ...rest }: ExternalMcpServer, revoke = false) => {
        batch(db, [
          ...(revoke ? revokedSteps(id) : []),
          run("insert or replace into external_mcp(id,name,json) values(?,?,?)", id, name, JSON.stringify(rest)),
        ])
        bumpConfig()
      },
      /** Gone, with every grant of its tools. */
      del: (id: string) => {
        batch(db, [...revokedSteps(id), run("delete from external_mcp where id=?", id)])
        bumpConfig()
      },
    },
    secrets: {
      ...named<Secret>(db, "secret", SecretId, bumpConfig),
      del: (id: string) => {
        batch(db, [
          run("delete from secret where id = ?", id),
          run("update provider set json = json_remove(json, '$.secret') where json_extract(json, '$.secret') = ?", id),
          run(
            "update decision_provider set json = json_remove(json, '$.secret') where json_extract(json, '$.secret') = ?",
            id,
          ),
        ])
        bumpConfig()
      },
    },
    providers: {
      ...named<Provider>(db, "provider", ProviderId, bumpConfig),
      put: ({ id, name, ...rest }: Provider, rev?: string) => {
        if (rev !== undefined) {
          const current = q("select name, json from provider where id = ?").get(id) as {
            name?: string
            json?: string
          } | null
          const stored = current && { ...JSON.parse(current.json!), id, name: current.name }
          if (!stored || revisionHash(stored) !== rev)
            throw new Refused({
              code: "asset-changed",
              message: `provider ${id} has changed since it was read`,
              status: 409,
            })
        }
        batch(db, [
          run("insert or replace into provider(id,name,json) values(?,?,?)", id, name, JSON.stringify(rest)),
          ...unboundSteps(
            id,
            rest.models.map((m) => m.id),
          ),
        ])
        bumpConfig()
      },
      /** Gone with its write receipts and the roles' bindings to it. */
      del: (id: string) => {
        batch(db, [
          ...gcCollectSteps([gcTargetCollector("provider", id)]),
          run("delete from provider where id = ?", id),
          ...unboundSteps(id),
          ...targetGoneSteps("provider", id),
          ...gcFinishSteps(),
        ])
        bumpConfig()
      },
    },
    /** The catalog's writes: targets, receipts, card drafts (sqlite-writes.ts). */
    writes: writeStore(db, bumpConfig),
    ...agentStores(db, bumpConfig, configVersion),
    network: {
      read: () => parse<string | false | null>(q("select json from network where id = 1").get() as Row | null) ?? null,
      write: (proxy: string | false | null) => {
        q("insert or replace into network (id, json) values (1, ?)").run(JSON.stringify(proxy))
        bumpConfig()
      },
    },
    /** Decision model providers and the single active `{ provider, model }` selection. */
    decision: {
      providers: {
        ...named<DecisionProvider>(db, "decision_provider", ProviderId, bumpConfig),
        put: ({ id, name, ...rest }: DecisionProvider) => {
          batch(db, [
            run("insert or replace into decision_provider(id,name,json) values(?,?,?)", id, name, JSON.stringify(rest)),
            run(
              "delete from decision_active where id = 1 and provider = ? and not exists (select 1 from json_each(?) where value = decision_active.model)",
              id,
              JSON.stringify(rest.models),
            ),
            // a write that crossed its key's deletion names a key no longer there
            run(
              "update decision_provider set json = json_remove(json, '$.secret') where id = ? and json_extract(json, '$.secret') not in (select id from secret)",
              id,
            ),
          ])
          bumpConfig()
        },
        del: (id: string) => {
          batch(db, [
            run("delete from decision_provider where id = ?", id),
            run("delete from decision_active where id = 1 and provider = ?", id),
          ])
          bumpConfig()
        },
      },
      active: {
        read: (): DecisionTarget | null => {
          const row = q("select provider, model from decision_active where id = 1").get() as {
            provider: string
            model: string
          } | null
          return row ? { provider: ProviderId.make(row.provider), model: ModelId.make(row.model) } : null
        },
        write: (target: DecisionTarget | null) => {
          if (target === null) q("delete from decision_active where id = 1").run()
          else
            q("insert or replace into decision_active (id, provider, model) values (1, ?, ?)").run(
              target.provider,
              target.model,
            )
          bumpConfig()
        },
      },
    },
    /** What outside agents may do (runtime outside.ts `OutsideSettings`), one row; decoded by the caller. */
    outside: {
      read: (): unknown => parse<unknown>(q("select json from outside where id = 1").get() as Row | null),
      write: (s: unknown) => {
        q("insert or replace into outside (id, json) values (1, ?)").run(JSON.stringify(s))
        bumpConfig()
      },
    },
    names: nameStore(db, bumpConfig),
    cards: cardStore(db, released, bumpConfig),
    depots: named<DepotRow>(db, "depot", DepotId),
    ...storyStore(db, () => closed, released, bumpConfig),
    ...chatStore(db, () => closed, released),
    calls: (story: StoryId) => storyCalls(db, story),
    /** A free chat's calls, read as `ChatCall`s (sqlite-calls.ts). */
    chatCalls: (story: StoryId) => storyCalls<ChatCall>(db, story),
    evidence: (story: StoryId) => createSqliteContextPort(db, story),
    conversations: createSqliteConversationPort(db),
    /** What a card's view stands on, in one batch (sqlite-view.ts): at a top-level read boundary, never inside a
     *  transaction. */
    viewRows: (ask: Parameters<typeof viewRows>[1]): ViewRows => viewRows(db, ask),
    /** The pick rows for a card (and optionally a story), in one batch (sqlite-view.ts): at a top-level read boundary. */
    pickRows: (ask: Parameters<typeof pickRows>[1]): PickRows => pickRows(db, ask),
    close: () => {
      if (closed) return
      closed = true
      db.close()
      onClose?.()
    },
  }
}
