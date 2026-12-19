import { test } from "vite-plus/test"
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"
import { open } from "../src/data.ts"
import { latest } from "../src/sqlite-schema.ts"
import { dehydrateCall } from "../src/stored-call.ts"
// v33 → v34 (sqlite-story-policy.ts `migrateRecentWindow`, #350): the install's ceiling is the recent transcript's and
// the only one, kept in whatever shape it is stored; a story's own goes with its column; the prose handoff goes off
// every node; the context a model entry declared goes off its provider. The calls the retired handoff made stay as they were filed: the call log is evidence that ages out on its
// own (sqlite-calls.ts `traced`), not the migration's to cut short.

const pair = { default: { provider: "p", model: "m" } }
const entry = { enabled: true, defaultFormat: "anthropic", endpoints: { anthropic: { url: "https://p.example" } } }
/** Two providers as v33 stored them: one whose entries declared a context (one beside an output cap), one that never did. */
const providers = {
  p: JSON.stringify({
    ...entry,
    models: [
      { id: "m", contextTokens: 128_000, maxOutputTokens: 4_000 },
      { id: "n", contextTokens: 32_000 },
    ],
  }),
  q: JSON.stringify({ ...entry, models: [{ id: "m", effort: "high" }] }),
}
const told = "她站在十年前分别的栈桥上。".repeat(16) // long enough to be stored as a blob beside its call

/** A direct call as the runtime reported it under `task`: its own answer, and a reference text it shares with every
 *  other call (one blob for all). `escaped`: it carries a key the store's envelope reserves, so it is filed escaped. */
const direct = (task: string, escaped = false) =>
  ({
    kind: "call",
    phase: "direct",
    msgs: [{ role: "user", content: told }],
    out: { [task]: `${task}:${told}` },
    usage: { input: 1, output: 1 },
    ms: 1,
    task,
    ...(escaped && { $text: "kept as it was written" }),
  }) as unknown as Call

/** A call as the store files it (sqlite-calls.ts), its long text in the blob table. */
const filed = (db: Database, node: number, call: Call) => {
  const { envelope, objects } = dehydrateCall(call)
  db.query("insert into call(story,node,json) values(1,?,?)").run(node, JSON.stringify(envelope))
  const seq = db.query("select max(seq) from call").values()[0][0] as number
  for (const [hash, body] of objects) {
    db.query("insert or ignore into blob(hash,encoding,body,byte_len,created_at) values(?,'utf8',?,?,1)").run(
      hash,
      body,
      body.length,
    )
    db.query("insert into call_ref(seq,hash) values(?,?)").run(seq, hash)
  }
  return [...objects.keys()]
}

/** A library at v33 (the story's own `budget` column back) with the routing row `routing` (none: no row), a story whose
 *  own ceiling is set, a node carrying a handoff beside one that never did, the handoff's calls (one filed escaped) and
 *  a dream's; opened. */
const opened = (routing: Record<string, unknown> | undefined) => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-recent-window-"))
  const file = join(dir, "tavern.db")
  try {
    open(file).close()
    const db = new Database(file)
    db.exec("alter table story add column budget text; pragma user_version = 33")
    db.exec("delete from routing")
    if (routing) db.query("insert into routing(id,json) values(1,?)").run(JSON.stringify(routing))
    db.query(`insert into story(id,card,head,next,updated,budget) values(1,'c',1,2,1,'{"ceiling":20000}')`).run()
    for (const [id, json] of Object.entries(providers))
      db.query("insert into provider(id,name,json) values(?,?,?)").run(id, id, json)
    const handed = { input: { text: "上栈桥" }, prose: "她走上栈桥。", handoff: "前情：两人在渡口分别。" }
    const plain = { input: { text: "继续" }, prose: "潮声。" }
    db.query("insert into node(story,id,parent,json) values(1,0,null,?)").run(JSON.stringify(handed))
    db.query("insert into node(story,id,parent,json) values(1,1,0,?)").run(JSON.stringify(plain))
    const calls = { 0: [direct("handoff"), direct("handoff", true)], 1: [direct("dream")] }
    for (const [node, cs] of Object.entries(calls)) for (const c of cs) filed(db, Number(node), c)
    const stored = () => ({
      calls: db.query("select story, node, json from call order by seq").values(),
      refs: db.query("select seq, hash from call_ref order by seq, hash").values(),
      blobs: db.query("select hash, body from blob order by hash").values(),
    })
    const before = stored()
    const routingBefore = db.query("select json from routing").values()
    db.close()

    const data = open(file)
    let read
    try {
      read = {
        routing: data.routing.read(),
        story: data.stories.get(StoryId.make(1)),
        trace: data.calls(StoryId.make(1)).list(),
      }
    } finally {
      data.close()
    }
    const raw = new Database(file)
    try {
      return {
        ...read,
        routingBefore,
        routingAfter: raw.query("select json from routing").values(),
        version: raw.query("pragma user_version").values()[0][0],
        columns: raw.query("select name from pragma_table_info('story') where name = 'budget'").values(),
        nodes: raw.query("select id, json from node order by id").values() as [number, string][],
        providers: Object.fromEntries(raw.query("select id, json from provider order by id").values()) as Record<
          string,
          string
        >,
        handed,
        plain,
        calls,
        before,
        after: {
          calls: raw.query("select story, node, json from call order by seq").values(),
          refs: raw.query("select seq, hash from call_ref order by seq, hash").values(),
          blobs: raw.query("select hash, body from blob order by hash").values(),
        },
      }
    } finally {
      raw.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("v34 keeps the install's ceiling in every stored shape and drops the story's own", () => {
  // unset (no row, or a row without one: the app's default), a number the player typed, and null (no cap of theirs)
  for (const routing of [
    undefined,
    pair,
    { ...pair, budget: { ceiling: 20_000 } },
    { ...pair, budget: { ceiling: null } },
  ]) {
    const r = opened(routing)
    const label = JSON.stringify(routing)
    assert.equal(r.version, latest, label)
    assert.deepEqual(r.routingAfter, r.routingBefore, `the routing row untouched: ${label}`)
    assert.deepEqual(r.routing, routing, label)
    assert.deepEqual(r.columns, [], "the story's own ceiling goes with its column")
    assert.ok(r.story && !("budget" in r.story), "a story row names no ceiling of its own")
  }
})

test("v34 takes the handoff off every node and leaves every filed call as it was", () => {
  const r = opened(pair)
  const { handoff: _, ...rest } = r.handed
  assert.deepEqual(
    r.nodes.map(([id, json]) => [id, JSON.parse(json)]),
    [
      [0, rest],
      [1, r.plain],
    ],
  )
  assert.equal(r.nodes[1][1], JSON.stringify(r.plain), "a node that never had a handoff is not rewritten")
  const envelopes = r.before.calls.map(([, , json]) => JSON.parse(json as string) as { call: object })
  assert.deepEqual(
    envelopes.map((e) => "$esc" in e.call),
    [false, true, false],
    "one of the handoff's calls filed escaped",
  )
  // the retired task's calls, plain and escaped, their own payloads and the one they share with the dream: all kept
  assert.deepEqual(r.after, r.before, "the call log, its refs and its blobs untouched")
  assert.deepEqual(
    r.trace,
    r.calls,
    "the Inspector's trace reads every call back whole, the retired task's by its name",
  )
})

test("v34 takes the declared context off every model entry, the rest of the provider as it was", () => {
  const r = opened(pair)
  assert.deepEqual(JSON.parse(r.providers.p), {
    ...entry,
    models: [{ id: "m", maxOutputTokens: 4_000 }, { id: "n" }],
  })
  assert.equal(r.providers.q, providers.q, "a provider that declared none is not rewritten")
})
