// The catalog's writes on SQLite (#352 M3, runtime catalog/writes.ts): the player's settings and assets read as the
// targets a write names, a write landed in one batch with the receipt it issues (or the undo it marks) and both values in
// the blob store, the receipts and the card drafts. A batch holds to the row as it was read (`held`: the stored text, not
// a hash of it), so a write that lost to another one in between fails whole and nothing lands. Retention: a target keeps
// its newest receipts (`RECEIPTS_PER_TARGET`), and they go with it when it is deleted (`targetGoneSteps`); a conversation's
// deletion leaves its receipts, unnamed; a draft goes with its conversation, and the drafts made outside one are the
// newest few (`LOOSE_DRAFTS`). The hashes a receipt or a draft names are kept from GC (sqlite-queries.ts `unreachable`).
import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import { ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { MutationReceipt, TargetRef } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import {
  LOOSE_DRAFTS,
  STEPS_PER_DRAFT,
  RECEIPTS_PER_TARGET,
  type CardDraft,
  type ListedKind,
  type TargetState,
  type TargetWrite,
} from "@effect-tavern/runtime/src/catalog/writes.ts"
import { mergeProviderFace, providerFace, providerFacts } from "@effect-tavern/runtime/src/catalog/provider-face.ts"
import type { Schema } from "effect"
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { Refused } from "./errors.ts"
import { agentStep, agentTarget, agentTargets, unboundSteps } from "./sqlite-agents.ts"
import { objects } from "./sqlite-view.ts"
import { batch, rows, requireRow, run, type Step } from "./sqlite-batch.ts"
import { gcCollectSteps, gcFinishSteps, draftHashes, type Row } from "./sqlite-queries.ts"

type Json = Schema.Json

/** v35 */
export const RECEIPT_SQL = `create table if not exists mutation_receipt(id text primary key, op text not null,
  summary text not null, target_kind text not null, target_id text not null,
  before_hash text not null references blob(hash) on delete restrict,
  after_hash text not null references blob(hash) on delete restrict,
  surface text not null, conversation integer references story(id) on delete set null, call_id text,
  created_at integer not null, undone_at integer);
  create index if not exists mutation_receipt_target on mutation_receipt(target_kind, target_id, created_at desc);
  create index if not exists mutation_receipt_conversation on mutation_receipt(conversation, created_at desc);
  create index if not exists mutation_receipt_before on mutation_receipt(before_hash);
  create index if not exists mutation_receipt_after on mutation_receipt(after_hash);
`
export const WRITES_SQL = `${RECEIPT_SQL} create table if not exists card_draft(id text primary key, hash text not null references blob(hash) on delete restrict,
  card text not null, title text, base_card text, base_revision text, summary text not null, surface text not null,
  conversation integer references story(id) on delete cascade, call_id text, created_at integer not null,
  opened_at integer, opened_card text);
  create index if not exists card_draft_conversation on card_draft(conversation, created_at desc);
  create index if not exists card_draft_hash on card_draft(hash);
  create index if not exists card_draft_base on card_draft(base_card)`

/** The receipts (and, for a card, the drafts of edits to it) that go with a deleted target, before the batch's GC. */
export const targetGoneSteps = (kind: TargetRef["kind"], id: string): Step[] => [
  run("delete from mutation_receipt where target_kind=? and target_id=?", kind, id),
  ...(kind === "card" ? [run("delete from card_draft where base_card=?", id)] : []),
]

/** The message a held row's check fails with: the target moved after it was read. */
export const TARGET_MOVED = "the target changed meanwhile"

/** A target as stored: what a port lends of it, the check that holds a batch to the row as read, and the row itself. */
export interface StoredTarget {
  readonly state: TargetState
  readonly held: Step
  readonly row: Row
}

const blobSteps = (values: readonly Json[], at: number) =>
  values.map((v) => {
    const o = checkpointObject(v)
    return run(
      "insert or ignore into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,?)",
      o.hash,
      o.body,
      o.size,
      at,
    )
  })

const receiptOf = (r: Row): MutationReceipt => ({
  id: r["id"] as string,
  op: r["op"] as string,
  summary: r["summary"] as string,
  targetKind: r["target_kind"] as MutationReceipt["targetKind"],
  targetId: r["target_id"] as string,
  beforeHash: ObjectId.make(r["before_hash"] as string),
  afterHash: ObjectId.make(r["after_hash"] as string),
  surface: r["surface"] as MutationReceipt["surface"],
  ...(r["conversation"] != null && { conversation: StoryId.make(r["conversation"] as number) }),
  ...(r["call_id"] != null && { callId: r["call_id"] as string }),
  createdAt: r["created_at"] as number,
  ...(r["undone_at"] != null && { undoneAt: r["undone_at"] as number }),
})

const draftOf = (r: Row): CardDraft => ({
  id: r["id"] as string,
  summary: r["summary"] as string,
  card: r["card"] as string,
  ...(r["title"] != null && { title: r["title"] as string }),
  hash: ObjectId.make(r["head_hash"] as string),
  ...(r["base_card"] != null && {
    base: {
      card: r["base_card"] as string,
      revision: r["base_hash"] == null ? null : ObjectId.make(r["base_hash"] as string),
    },
  }),
  surface: r["surface"] as CardDraft["surface"],
  ...(r["conversation"] != null && { conversation: StoryId.make(r["conversation"] as number) }),
  ...(r["call_id"] != null && { callId: r["call_id"] as string }),
  createdAt: r["created_at"] as number,
  ...(r["opened_at"] != null && { openedAt: r["opened_at"] as number }),
  ...(r["opened_card"] != null && { openedCard: r["opened_card"] as string }),
})

const NAMED = new Set<TargetRef["kind"]>(["hat", "pack", "persona", "provider"])

/** Only while the draft is unopened and stands as it was read. */
const heldDraft = (draft: CardDraft) =>
  requireRow(
    TARGET_MOVED,
    "select 1 from card_draft where id=? and head_hash=? and opened_at is null",
    draft.id,
    draft.hash,
  )
const collectDraft = (id: string) =>
  gcCollectSteps([run(`insert or ignore into temp._gc_cand ${draftHashes("id=?1")}`, id)])
/** A draft marked opened as `card`, in the batch that puts it on the shelf: its private steps go. */
export const openSteps = (draft: CardDraft, card: string, at: number) => [
  heldDraft(draft),
  ...collectDraft(draft.id),
  run("update card_draft set opened_at=?,opened_card=? where id=?", at, card, draft.id),
  run("delete from card_draft_step where draft=?", draft.id),
  ...gcFinishSteps(0),
]

export const writeStore = (db: Database, onConfigWrite?: () => void) => {
  const q = (sql: string) => db.query(sql)
  const one = (sql: string, ...params: (string | number | null)[]) => q(sql).get(...params) as Row | null
  const all = (sql: string, ...params: (string | number | null)[]) => q(sql).all(...params) as Row[]

  const faceOf = (kind: TargetRef["kind"], r: Row): TargetState => {
    const json = JSON.parse(r["json"] as string)
    const id = r["id"] as string
    switch (kind) {
      case "persona":
        return { value: { id, name: r["name"] as string, text: json } }
      case "provider": {
        const p = { ...json, id, name: r["name"] } as Provider
        return { value: providerFace(p), facts: providerFacts(p) }
      }
      case "card":
        return { value: normalizedAsset(kind, { ...json, id }) }
      default:
        return { value: normalizedAsset(kind, { ...json, id, name: r["name"] }) }
    }
  }

  const read = (t: TargetRef): StoredTarget | undefined => {
    if (t.kind === "agent") return agentTarget(db, t.id, TARGET_MOVED)
    if (t.kind === "card") {
      const r = one("select id, json from card where id = ?", t.id)
      return r
        ? {
            state: faceOf("card", r),
            held: requireRow(TARGET_MOVED, "select 1 from card where id=? and json=?", t.id, r["json"] as string),
            row: r,
          }
        : undefined
    }
    const r = one(`select id, name, json from ${t.kind} where id = ?`, t.id)
    return r
      ? {
          state: faceOf(t.kind, r),
          held: requireRow(
            TARGET_MOVED,
            `select 1 from ${t.kind} where id=? and name=? and json=?`,
            t.id,
            r["name"] as string,
            r["json"] as string,
          ),
          row: r,
        }
      : undefined
  }

  const list = (kind: ListedKind): (TargetState & { id: string })[] => {
    if (kind === "agent") return agentTargets(db)
    return all(`select id, name, json from ${kind} order by name, id`).map((r) => ({
      id: r["id"] as string,
      ...faceOf(kind, r),
    }))
  }

  /** The receipt issued with its two values (and the oldest past what the target keeps let go), or the undo marked. */
  const markSteps = (w: TargetWrite): Step[] => {
    if ("hold" in w.mark) return []
    if ("undo" in w.mark) {
      const expected = JSON.stringify(w.mark.undo.map((r) => [r.id, r.beforeHash, r.afterHash, r.conversation]))
      return [
        requireRow(
          TARGET_MOVED,
          `select count(*) from json_each(?1) e join mutation_receipt r
          on r.id=e.value->>0 and r.before_hash=e.value->>1 and r.after_hash=e.value->>2
          and r.conversation is (e.value->>3) and r.undone_at is null having count(*)=json_array_length(?1)`,
          expected,
        ),
        run(
          "update mutation_receipt set undone_at=? where id in (select value->>0 from json_each(?))",
          w.mark.at,
          expected,
        ),
      ]
    }
    const r = w.mark.issue
    // Coalesce the two oldest links only when their target, conversation and content boundary agree.
    const tail = all(
      `select id,before_hash,after_hash,conversation,undone_at from mutation_receipt
      where target_kind=? and target_id=? order by created_at desc,rowid desc limit 2 offset ?`,
      r.targetKind,
      r.targetId,
      RECEIPTS_PER_TARGET - 2,
    )
    const [next, first] = tail
    const join =
      first &&
      first["conversation"] != null &&
      next["conversation"] === first["conversation"] &&
      first["after_hash"] === next["before_hash"] &&
      first["undone_at"] == null &&
      next["undone_at"] == null
    return [
      ...blobSteps([w.mark.before, w.value], r.createdAt),
      ...(w.opening ? openSteps(w.opening, w.target.id, r.createdAt) : []),
      run(
        "insert into mutation_receipt(id,op,summary,target_kind,target_id,before_hash,after_hash,surface,conversation,call_id,created_at) values(?,?,?,?,?,?,?,?,?,?,?)",
        r.id,
        r.op,
        r.summary,
        r.targetKind,
        r.targetId,
        r.beforeHash,
        r.afterHash,
        r.surface,
        r.conversation ?? null,
        r.callId ?? null,
        r.createdAt,
      ),
      ...(first
        ? [
            ...gcCollectSteps([
              run(
                "insert or ignore into temp._gc_cand select before_hash from mutation_receipt where id=?1 union select after_hash from mutation_receipt where id=?1",
                (join ? next : first)["id"] as string,
              ),
            ]),
            ...(join
              ? [
                  run(
                    "update mutation_receipt set after_hash=? where id=?",
                    next["after_hash"] as string,
                    first["id"] as string,
                  ),
                ]
              : []),
            run("delete from mutation_receipt where id=?", (join ? next : first)["id"] as string),
            ...gcFinishSteps(0),
          ]
        : []),
    ]
  }

  /** The value over the stored row (a provider's hidden fields kept as stored); a card is the shelf's to write. */
  const valueSteps = (t: TargetRef, value: Json, stored: StoredTarget): Step[] => {
    if (t.kind === "agent") return [agentStep(t.id, value)]
    if (!NAMED.has(t.kind)) throw new Error(`${t.kind} is not written here`)
    const whole =
      t.kind === "provider"
        ? (mergeProviderFace(
            { ...JSON.parse(stored.row["json"] as string), id: t.id, name: stored.row["name"] } as Provider,
            value,
          ) as unknown as Record<string, unknown>)
        : (value as Record<string, unknown>)
    const { id: _id, name, ...rest } = whole
    const json = t.kind === "persona" ? JSON.stringify(rest["text"]) : JSON.stringify(rest)
    const extra =
      t.kind === "provider"
        ? unboundSteps(
            t.id,
            ((whole["models"] as readonly { id: string }[] | undefined) ?? []).map((m) => m.id),
          )
        : []
    return [run(`update ${t.kind} set name=?, json=? where id=?`, name as string, json, t.id), ...extra]
  }

  return {
    read,
    list,
    markSteps,
    /** Writes of anything but a card, in one batch held to every row as read. Throws `TARGET_MOVED` when one moved. */
    land: (writes: readonly { readonly write: TargetWrite; readonly stored: StoredTarget }[]) => {
      batch(db, [
        ...writes.map(({ stored }) => stored.held),
        ...writes.flatMap(({ write, stored }) =>
          "hold" in write.mark ? [] : [...markSteps(write), ...valueSteps(write.target, write.value, stored)],
        ),
      ])
      onConfigWrite?.()
    },
    blob: (hash: string): Json | undefined => {
      const r = one("select body from blob where hash = ?", hash)
      return r ? (JSON.parse(r["body"] as string) as Json) : undefined
    },
    /** Batch blob read for receipt listings: returns raw UTF-8 bodies keyed by hash in one query. */
    blobs: (hashes: readonly ObjectId[]): ReadonlyMap<ObjectId, string> => {
      if (!hashes.length) return new Map()
      const rows = all(
        "select hash, body from blob where hash in (select value from json_each(?))",
        JSON.stringify(hashes),
      )
      const out = new Map<ObjectId, string>()
      for (const r of rows) out.set(ObjectId.make(r["hash"] as string, { disableChecks: true }), r["body"] as string)
      return out
    },
    receipts: {
      get: (id: string) => {
        const r = one("select * from mutation_receipt where id = ?", id)
        return r ? receiptOf(r) : undefined
      },
      list: ({ conversation, target, limit = 50 }: { conversation?: StoryId; target?: TargetRef; limit?: number }) => {
        const rows =
          conversation !== undefined && target !== undefined
            ? all(
                "select * from mutation_receipt where conversation = ?1 and target_kind = ?2 and target_id = ?3 order by created_at desc, rowid desc limit ?4",
                conversation,
                target.kind,
                target.id,
                limit,
              )
            : conversation !== undefined
              ? all(
                  "select * from mutation_receipt where conversation = ?1 order by created_at desc, rowid desc limit ?2",
                  conversation,
                  limit,
                )
              : target !== undefined
                ? all(
                    "select * from mutation_receipt where target_kind = ?1 and target_id = ?2 order by created_at desc, rowid desc limit ?3",
                    target.kind,
                    target.id,
                    limit,
                  )
                : all("select * from mutation_receipt order by created_at desc, rowid desc limit ?1", limit)
        return rows.map(receiptOf)
      },
    },
    drafts: {
      steps: (id: string) =>
        all("select seq,hash,summary,created_at from card_draft_step where draft=? order by seq desc", id).map((r) => ({
          seq: r["seq"] as number,
          hash: ObjectId.make(r["hash"] as string),
          summary: r["summary"] as string,
          createdAt: r["created_at"] as number,
        })),
      put: (d: CardDraft, card: Json, base?: Json, prior?: CardDraft) => {
        const excess = `id in (select id from card_draft where conversation is null order by created_at desc,rowid desc limit -1 offset ${LOOSE_DRAFTS})`
        batch(db, [
          ...blobSteps(base === undefined ? [card] : [card, base], d.createdAt),
          run(
            `insert into card_draft(id,head_hash,card,title,base_card,base_hash,summary,surface,conversation,call_id,created_at) values(?,?,?,?,?,?,?,?,?,?,?)`,
            d.id,
            d.hash,
            d.card,
            d.title ?? null,
            d.base?.card ?? null,
            d.base?.revision ?? null,
            d.summary,
            d.surface,
            d.conversation ?? null,
            d.callId ?? null,
            d.createdAt,
          ),
          ...(prior
            ? [
                heldDraft(prior),
                ...collectDraft(prior.id),
                run("update card_draft_step set draft=? where draft=?", d.id, prior.id),
                run(
                  "insert into card_draft_step select ?1,coalesce(max(seq),0)+1,?2,?3,?4 from card_draft_step where draft=?1",
                  d.id,
                  prior.hash,
                  prior.summary,
                  prior.createdAt,
                ),
                run(
                  "delete from card_draft_step where draft=?1 and seq<=(select max(seq) from card_draft_step where draft=?1)-?2",
                  d.id,
                  STEPS_PER_DRAFT,
                ),
                run("delete from card_draft where id=?", prior.id),
                ...gcFinishSteps(0),
              ]
            : []),
          ...(d.conversation === undefined
            ? [
                ...gcCollectSteps([run(`insert or ignore into temp._gc_cand ${draftHashes(excess)}`)]),
                run(`delete from card_draft where ${excess}`),
                ...gcFinishSteps(0),
              ]
            : []),
        ])
      },
      get: (id: string) => {
        const r = one("select * from card_draft where id = ?", id)
        return r ? draftOf(r) : undefined
      },
      list: ({ conversation, limit = 50 }: { conversation?: StoryId; limit?: number }) =>
        (conversation !== undefined
          ? all(
              "select * from card_draft where conversation = ?1 order by created_at desc, rowid desc limit ?2",
              conversation,
              limit,
            )
          : all("select * from card_draft order by created_at desc, rowid desc limit ?1", limit)
        ).map(draftOf),
      del: (id: string): boolean => {
        const collect = collectDraft(id)
        const result = batch(db, [
          ...collect,
          rows("delete from card_draft where id=? and opened_at is null returning id", id),
          ...gcFinishSteps(0),
        ])
        return objects(result[collect.length]).length > 0
      },
    },
  }
}
export type WriteStore = ReturnType<typeof writeStore>

/** A PUT holds the exact row it checked until the batch commits. Older callers omit rev. */
export function holdRevision(db: Database, kind: TargetRef["kind"], id: string, rev?: string): Step[] {
  if (rev === undefined) return []
  const stored = writeStore(db).read({ kind, id })
  if (!stored || revisionHash(stored.state.value) !== rev)
    throw new Refused({ code: "asset-changed", message: `${kind} ${id} has changed since it was read`, status: 409 })
  return [{ ...stored.held, required: "asset-changed" }]
}
