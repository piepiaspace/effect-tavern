// A decision provider from Settings to a story's turn, over HTTP on both sides: the library's own server in front, an
// upstream speaking each protocol behind. The probe and the turn's theater judge send the same connection, the logbook
// reads the question it asked, no key or secret header reaches a log or an answer, and a turn asks the provider that was
// active when it began whatever Settings says meanwhile.
import { fake, type FakeReply } from "@effect-tavern/provider"
import { DECISION_FORMATS, type DecisionFormat, type DecisionSettings } from "@effect-tavern/provider/src/decision.ts"
import { CardId, ProductId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "vite-plus/test"
import { chat } from "../../runtime/test/cards/index.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { openLogbook } from "../src/logbook.ts"
import { readRequest } from "../src/logbook/body.ts"
import { memoryScreen } from "../src/term/screen.ts"
import { parseSse, withServer, withTempDir } from "./helpers.ts"

const CLEF = "/client/v4/accounts/acct/ai/run/@cf/cloudflare/clef"
const JUDGE = "Did anyone light a lantern?"
const card = {
  ...chat,
  id: CardId.make("lanterns"),
  lore: [],
  pipeline: { lookup: false, polish: false, record: false, offstage: false, dream: false },
  theaters: [
    {
      id: ProductId.make("aside"),
      on: true,
      trigger: "turn" as const,
      judge: JUDGE,
      text: "Write an aside.",
      schema: { type: "string" },
    },
  ],
}

interface Seen {
  path: string
  headers: Headers
  raw: string
}
/** One yes/no answer as each protocol's service gives it, told apart by the address it was asked at. */
const answerOf = (path: string, probability: number) => {
  const noul = { answers: { q0: { type: "noul", noul: probability } } }
  if (path === CLEF) return { result: noul, success: true, errors: [], messages: [] }
  if (path.startsWith("/openai/")) return { answers: [{ type: "predicate", name: "q0", probability }] }
  return noul
}

/** A library served over HTTP, its decision upstream, and a story whose one theater is judged. `narrating` runs inside
 *  the turn, once its prose is asked for and before its judge is. */
const withTavern = (
  run: (t: {
    call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any; text: string }>
    turn: (story: StoryId, text: string) => Promise<string[]>
    story: () => StoryId
    upstream: string
    seen: Seen[]
    /** What the upstream answers from here on: a chance of yes, or a refusal that repeats what it was sent. */
    answer: (next: number | "refuse") => void
    narrating: (hook: () => Promise<unknown>) => void
    logged: () => string
    shown: () => string[]
  }) => Promise<void>,
) =>
  withTempDir("tavern-decision-turn-", async (dir) => {
    const seen: Seen[] = []
    let answer: number | "refuse" = 1
    let narrating: () => Promise<unknown> = async () => {}
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { pathname: path } = new URL(req.url)
        const raw = await req.text()
        seen.push({ path, headers: req.headers, raw })
        if (answer !== "refuse") return Response.json(answerOf(path, answer))
        const sent = [...req.headers].map(([k, v]) => `${k}: ${v}`).join("; ")
        return Response.json({ error: { message: `refused ${sent}` }, message: `refused ${sent}` }, { status: 403 })
      },
    })
    const model = fake(async (o): Promise<FakeReply> => {
      const doc = readStage(o)
      if (!doc.schemas) {
        const hook = narrating
        narrating = async () => {}
        await hook()
      }
      return defaultAnswer(doc, { aside: "The lanterns drift." })
    })
    const screen = memoryScreen({ columns: 120 })
    const logbook = openLogbook({ screen, dir })
    const data = open(":memory:")
    try {
      const lib = library({ data, logbook, model: () => model })
      logbook.host({ url: "http://localhost", data: dir, version: "test" })
      lib.cards.install(card, { via: "file" })
      await withServer(lib, async (base) => {
        await run({
          call: async (method, path, body) => {
            const res = await fetch(base + path, {
              method,
              headers: { "content-type": "application/json" },
              ...(body !== undefined && { body: JSON.stringify(body) }),
            })
            const text = await res.text()
            return { status: res.status, body: JSON.parse(text || "null"), text }
          },
          turn: async (story, text) => {
            const res = await fetch(base, {
              method: "POST",
              headers: { "x-tavern-story": String(story) },
              body: JSON.stringify({ kind: "advance", input: { text } }),
            })
            const events = parseSse(await res.text())
            const { log } = lib.session(story)
            assert.deepEqual(
              events.filter((e) => e.event === "error"),
              [],
            )
            await logbook.flush()
            return Object.keys(log.nodes.get(log.head!)!.theaters)
          },
          story: () => lib.stories.create(card.id),
          upstream: `http://127.0.0.1:${upstream.port}`,
          seen,
          answer: (next) => void (answer = next),
          narrating: (hook) => void (narrating = hook),
          logged: () => readFileSync(join(dir, "turns.jsonl"), "utf8"),
          shown: () => screen.shown(),
        })
      })
    } finally {
      await upstream.stop(true)
      data.close()
    }
  })

const SERVICES: { id: string; format: DecisionFormat; url: string; exact?: true; at: string; auth: string }[] = [
  { id: "or", format: "openrouter", url: "/openrouter/v1/", at: "/openrouter/v1/decisions", auth: "authorization" },
  { id: "s1", format: "systemone", url: "/systemone/v1", at: "/systemone/v1/systemone", auth: "authorization" },
  { id: "cf", format: "systemone", url: CLEF, exact: true, at: CLEF, auth: "authorization" },
  { id: "gg", format: "google", url: "/google/v1beta", at: "/google/v1beta/decisions", auth: "x-goog-api-key" },
  { id: "oa", format: "openai", url: "/openai/v1", at: "/openai/v1/decisions", auth: "authorization" },
]

test("every protocol: saved, activated, probed, then judging a turn's theater, with no secret in a log or an answer", () =>
  withTavern(async (t) => {
    for (const { id, format, url, exact, at, auth } of SERVICES) {
      const key = `vault-key-${id}-0123456789`
      const token = `gateway-token-${id}-9876543210`
      const secret = (await t.call("POST", "/secrets", { name: id, value: key })).body.id
      const saved = {
        name: DECISION_FORMATS[format].name,
        enabled: true,
        format,
        url: t.upstream + url,
        ...(exact && { exact }),
        headers: { "x-gateway-token": token },
        secret,
        models: ["judge-model"],
      }
      assert.equal((await t.call("PUT", `/decision/providers/${id}`, saved)).status, 200, id)
      const active = { provider: id, model: "judge-model" }
      const settings: DecisionSettings = (await t.call("PUT", "/decision/active", active)).body
      assert.deepEqual(settings.active, active)

      t.answer(1)
      t.seen.length = 0
      const probe = await t.call("POST", `/decision/providers/${id}/test`, { model: "judge-model" })
      assert.deepEqual([probe.body.ok, probe.body.url, probe.body.status], [true, t.upstream + at, 200], id)

      // The judge's clear yes lets the theater run; its clear no skips it. A key the player pastes into the line is
      // masked before it leaves.
      const story = t.story()
      assert.deepEqual(await t.turn(story, `河灯。${key} ${token}`), ["aside"], id)
      t.answer(0)
      assert.deepEqual(await t.turn(story, "没有灯。"), [], id)
      assert.deepEqual(
        t.seen.map((r) => r.path),
        [at, at, at],
      )
      for (const r of t.seen) {
        assert.equal(r.headers.get(auth), auth === "authorization" ? `Bearer ${key}` : key)
        assert.equal(r.headers.get("x-gateway-token"), token)
        assert.ok(!r.raw.includes(key) && !r.raw.includes(token), `${id}: a secret in a request's body`)
      }
      // the request reads as its state and its one question, word for word, and nothing else
      const read = readRequest(t.seen[1].raw)!
      assert.equal(read.said.length, 1)
      assert.ok(read.said[0].texts.join("").includes("<input>\n河灯。**** ****\n</input>"), read.said[0].texts.join(""))
      assert.deepEqual(read.facts, [])
      assert.equal(read.questions?.length, 1)
      assert.equal(read.questions[0].id, "q0")
      assert.ok(read.questions[0].texts[0].endsWith(JUDGE))
      assert.ok(t.shown().some((row) => row.includes(JUDGE)))

      // A refusal that repeats the request's headers: the probe's answer and both logs are masked, and the theater runs
      // as without a judge.
      t.answer("refuse")
      const refused = await t.call("POST", `/decision/providers/${id}/test`, { model: "judge-model" })
      assert.deepEqual([refused.body.ok, refused.body.status], [false, 403])
      assert.deepEqual(await t.turn(story, "又一盏。"), ["aside"], id)
      assert.ok(t.logged().includes("refused"))
      for (const [where, text] of [
        ["the probe", refused.text],
        ["turns.jsonl", t.logged()],
        ["the terminal", t.shown().join("\n")],
      ])
        assert.ok(!text.includes(key) && !text.includes(token), `${id}: a secret in ${where}`)
    }
  }))

test("a turn asks the provider it began with, whatever happens to it meanwhile; the next asks as the settings stand", () =>
  withTavern(async (t) => {
    const secret = async (name: string) =>
      (await t.call("POST", "/secrets", { name, value: `key-of-${name}-0123456789` })).body.id as string
    const put = async (id: string, key: string, more: object = {}) =>
      t.call("PUT", `/decision/providers/${id}`, {
        name: id,
        enabled: true,
        format: "systemone",
        url: `${t.upstream}/${id}`,
        secret: key,
        models: ["m"],
        ...more,
      })
    const activate = (id: string) => t.call("PUT", "/decision/active", { provider: id, model: "m" })
    await put("b", await secret("b"))

    const changes: [string, (key: string) => Promise<unknown>, string[]][] = [
      ["switched", () => activate("b"), ["/b/systemone"]],
      ["disabled", (key) => put("a", key, { enabled: false }), []],
      ["moved", (key) => put("a", key, { url: `${t.upstream}/moved` }), ["/moved/systemone"]],
      ["its model removed", (key) => put("a", key, { models: [] }), []],
      ["deleted", () => t.call("DELETE", "/decision/providers/a"), []],
      ["its key deleted", (key) => t.call("DELETE", `/secrets/${key}`), []],
    ]
    for (const [change, make, after] of changes) {
      const key = await secret("a")
      await put("a", key)
      await activate("a")
      const story = t.story()
      t.seen.length = 0
      t.narrating(() => make(key))
      t.answer(0)
      assert.deepEqual(await t.turn(story, "河灯。"), [], `${change}: the judge's no still counts`)
      assert.deepEqual(
        t.seen.map((r) => [r.path, r.headers.get("authorization")]),
        [["/a/systemone", "Bearer key-of-a-0123456789"]],
        change,
      )
      t.seen.length = 0
      await t.turn(story, "又一盏。")
      assert.deepEqual(
        t.seen.map((r) => r.path),
        after,
        change,
      )
    }
  }))
