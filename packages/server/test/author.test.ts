import { test } from "vite-plus/test"
import { CardId, HatId, ModelId, ProductId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import assert from "node:assert/strict"
import { LLMock } from "@copilotkit/aimock"
import { decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { Effect } from "effect"
import { fake, fakeText, type FakeCall } from "@effect-tavern/provider"
import { resolveAgents } from "@effect-tavern/runtime/src/agents/index.ts"
import { bare } from "../../runtime/test/cards/index.ts"
import { author } from "../src/author.ts"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { app } from "../src/listener.ts"
import { node } from "../src/wire.ts"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { onWorks } from "@effect-tavern/runtime/support/wearing.ts"

const card = {
  ...bare,
  id: CardId.make("workshop"),
  title: "workshop",
  fiction: [{ id: "setting", text: "设定占位。" }],
}

const input = { card, select: ["fiction.setting"], intent: "mechanism" }
const state = {
  schema: { type: "object", properties: { bond: { type: "integer", minimum: 0, maximum: 10 } }, required: ["bond"] },
  initial: { bond: 0 },
}
const good = { state, theaters: [{ id: "close" }], bindings: [] }
// an `over` on a path the state does not have: an error the compile repairs and the gate refuses
const missing = { ...good, over: { path: "missing", is: 0 } }
const blank = (c: { theaters?: readonly { id: string; text: string }[] }) =>
  c.theaters?.find((t) => t.id === "close")?.text

test("a card operation runs as the Author on the one pinned model too, and refuses a model its role cannot use", async () => {
  const data = open(":memory:")
  const sent: FakeCall[] = []
  const model = fake((o) => {
    sent.push(o)
    return { text: "[]" }
  })
  const lib = library({ data, model: () => model, pinned: true })
  try {
    const hat = HatId.make("h")
    data.hats.put({ id: hat, name: "H", review: { head: [{ role: "user", text: "Read closely." }] } })
    lib.agents.set("builtin:author", { works: { review: { hat, effort: "low" } } })
    await lib.author.review({ card })
    assert.ok(sent[0].prompt.some((m) => fakeText(m) === "Read closely."))
    const { compat } = sent[0].providerOptions as { compat?: { reasoningEffort?: string } }
    assert.equal(compat?.reasoningEffort, "low")
  } finally {
    await Effect.runPromise(lib.close)
    data.close()
  }
  const role = resolveAgents({})["builtin:author"]
  const { works } = role.definition
  const review = { ...works.review, demands: { needs: ["tools" as const] } }
  const needy = { ...role, definition: { ...role.definition, works: { ...works, review } } }
  const alone = author(
    () => ({ ...model, tools: false }),
    () => undefined,
    {},
    () => needy,
  )
  await assert.rejects(alone.review({ card }), /needs a model with tools/)
  assert.equal(sent.length, 1, "refused before anything is sent")
})

test("the workshop compiles, sorts and reviews a card through the host", async () => {
  const mock = new LLMock({ port: 0 })
  await mock.start()
  const data = open(":memory:")
  const model = { provider: ProviderId.make("p"), model: ModelId.make("author-model") }
  const configure = (db: typeof data) => {
    db.secrets.put({ id: SecretId.make("k"), name: "K", type: "api_key", value: "test-key" })
    db.providers.put({
      id: ProviderId.make("p"),
      name: "P",
      enabled: true,
      secret: SecretId.make("k"),
      defaultFormat: "openai-compatible",
      endpoints: { "openai-compatible": { url: mock.url } },
      models: [{ id: ModelId.make("author-model") }],
    })
    db.agents.write("builtin:author", onWorks("builtin:author", { model }))
  }
  configure(data)
  const lib = library({ data })
  lib.cards.install(card, { via: "file" }) // the workshop edits a card of the shelf
  /** A card's text to the install route, over the card of that id. */
  const install = (value: unknown) => request("/cards?replace=1", "POST", value)
  const server = createServer(node(app(handle(lib), { bind: "127.0.0.1", hosts: [], lang: "en" })))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const request = (path: string, method = "GET", value?: unknown) =>
    fetch(url + "/api" + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    })
  const fixture = (value: unknown) => {
    mock.reset()
    mock.on({ model: "author-model" }, { content: JSON.stringify(value) })
  }
  const dir = mkdtempSync(join(tmpdir(), "workshop-"))

  try {
    // Normal compile leaves only author-owned blanks; no repair is spent on an empty theater.
    fixture(good)
    const result = await lib.author.compile(input)
    assert.equal(blank(result.candidate), "")
    assert.deepEqual(result.candidate.state, state)
    assert.equal(mock.getRequests().length, 1)
    const privateCard = {
      ...card,
      guard: ["private guard"],
      greetings: [{ note: "private opening" }],
      theaters: [
        { id: ProductId.make("aside"), label: "private label", text: "private question", judge: "private judge" },
      ],
      fiction: [...card.fiction, { id: "private", text: "unselected prose" }],
    }
    fixture(good)
    await lib.author.compile({ ...input, card: privateCard })
    const sent = JSON.stringify(mock.getRequests())
    for (const text of [
      "private guard",
      "private label",
      "private judge",
      "unselected prose",
      "private opening",
      "private question",
    ])
      assert.ok(!sent.includes(text))
    // Each of the Author's works wears its own Hat, on its own model.
    const rolesSent = () =>
      (mock.getRequests().at(-1)!.body as { messages: { role: string }[] }).messages.map((m) => m.role)
    const bareRoles = rolesSent()
    data.hats.put({
      id: HatId.make("h"),
      name: "H",
      review: { head: [{ role: "assistant", text: "Ready for {{char}}." }] },
    })
    const hat = HatId.make("h")
    const named = { ...card, names: { char: "Lin" } }
    lib.agents.set("builtin:author", { works: { compile: { model, hat } } })
    fixture(good)
    await lib.author.compile({ ...input, card: named })
    assert.deepEqual(rolesSent(), ["system", "assistant", "user"])
    assert.ok(JSON.stringify(mock.getRequests()).includes("Ready for Lin."))
    lib.agents.set("builtin:narrator", onWorks("builtin:narrator", { model, hat }))
    lib.agents.set("builtin:author", { works: { compile: { model, effort: "low" }, review: { model, hat } } })
    fixture(good)
    await lib.author.compile({ ...input, card: named })
    assert.deepEqual(rolesSent(), bareRoles, "another work's Hat is not its own")
    assert.equal((mock.getRequests().at(-1)!.body as { reasoning_effort?: string }).reasoning_effort, "low")
    // with every other work of both roles on a model, the one without is refused by its own name
    lib.agents.set("builtin:author", onWorks("builtin:author", { model }, ["chat", "sort", "review"]))
    const unset = await request("/author/compile", "POST", { ...input, card: named })
    assert.equal(unset.status, 400)
    const { message, ...refused } = (await unset.json()) as Record<string, string>
    assert.deepEqual(refused, { code: "no-model", agent: "builtin:author", work: "compile" }, message)
    lib.agents.set("builtin:author", onWorks("builtin:author", { model }))
    // the model never writes a theater's text
    fixture({ ...good, theaters: [{ id: "close", text: "model prose" }] })
    assert.equal(blank((await lib.author.compile(input)).candidate), "")
    // Structural repair receives the errors but never the author's blank.
    mock.reset()
    mock.on({ userMessage: /"previous"/ }, { content: JSON.stringify(good) })
    mock.on({ model: "author-model" }, { content: JSON.stringify(missing) })
    const repaired = await lib.author.compile(input)
    assert.equal(mock.getRequests().length, 2)
    assert.ok(repaired.diagnostics.every((d) => d.level !== "error" || d.rule === "empty-text"))
    const repair = JSON.stringify(mock.getRequests()[1])
    assert.ok(repair.includes("state-path") && !repair.includes("empty-text"), repair)
    fixture(missing)
    const invalid = await lib.author.compile(input)
    assert.ok(
      invalid.diagnostics.some((d) => d.level === "error" && d.message === 'unknown state path "missing"'),
      JSON.stringify(invalid.diagnostics),
    )
    assert.equal(mock.getRequests().length, 2)
    // Three sort fixtures: normal, out-of-range/duplicate, and an extra text field.
    fixture([{ paragraphs: [1, 0], to: "fiction.new" }])
    assert.equal(
      (await lib.author.sort({ card, source: "  one  \n\ntwo" })).candidate.fiction.at(-1)!.text,
      "  one  \n\ntwo",
    )
    assert.equal(
      (await lib.author.sort({ card, source: "ignored", paragraphs: [" a ", " b "] })).candidate.fiction.at(-1)!.text,
      " a \n\n b ",
    )
    for (const paragraphs of [[2], [0, 0]]) {
      fixture([{ paragraphs, to: "fiction.new" }])
      await assert.rejects(lib.author.sort({ card, source: "one" }))
    }
    fixture([{ paragraphs: [0], to: "fiction.new", text: "rewritten" }])
    assert.equal((await lib.author.sort({ card, source: "one" })).candidate.fiction.at(-1)!.text, "one")
    // Three review fixtures: real paths, invented paths, and forbidden severity.
    const warning = { rule: "review:consistency", level: "warn", path: "fiction.setting.text", message: "Check intent" }
    fixture([warning])
    assert.deepEqual((await lib.author.review({ card })).diagnostics, [warning])
    fixture([{ ...warning, path: "fiction.missing" }])
    assert.deepEqual((await lib.author.review({ card })).diagnostics, [])
    fixture([{ ...warning, level: "error" }])
    await assert.rejects(lib.author.review({ card }))
    // Every way onto the shelf has the same gate: a candidate the compile left in error is refused whole, by an
    // install, by the workshop's save and over HTTP, and the card on the shelf stands.
    assert.throws(() => lib.cards.install(invalid.candidate, { via: "file" }, { replace: true }), /state-path/)
    assert.throws(() => lib.cards.save(card.id, invalid.candidate), /state-path/)
    const wholeUrl = `/cards/${card.id}/whole`
    for (const rejected of [
      await install(invalid.candidate),
      await request(wholeUrl, "PUT", { card: invalid.candidate }),
    ]) {
      assert.equal(rejected.status, 400)
      assert.deepEqual(await rejected.json(), {
        message:
          'error empty-text theaters.close.text: author text is empty\nerror state-path over: unknown state path "missing"',
        code: "card-invalid",
        diagnostics: [
          {
            level: "error",
            rule: "empty-text",
            path: "theaters.close.text",
            message: "author text is empty",
          },
          {
            level: "error",
            rule: "state-path",
            path: "over",
            message: 'unknown state path "missing"',
          },
        ],
      })
    }
    const invalidInitial = {
      ...card,
      state: {
        schema: { type: "object", properties: { x: { type: "integer", minimum: 0, maximum: 1 } } },
        initial: { x: 2 },
      },
    }
    assert.throws(() => lib.cards.install(invalidInitial, { via: "file" }, { replace: true }))
    assert.equal((await install(invalidInitial)).status, 400)
    assert.equal((await request(wholeUrl, "PUT", { card: invalidInitial })).status, 400)
    assert.equal((await request(wholeUrl, "PUT", { card: { ...card, id: "wrong" } })).status, 400)
    assert.deepEqual(((await (await request(wholeUrl)).json()) as { card: unknown }).card, card)
    assert.equal((await request("/cards/missing/whole")).status, 404)
    // The workshop's save is the card: the one that arrived as a file is still that file's, now edited.
    const retitled = { ...card, title: "Retitled" }
    const published = await request(wholeUrl, "PUT", { card: retitled })
    assert.equal(published.status, 200)
    assert.deepEqual(((await published.json()) as { card: unknown }).card, {
      ...lib.cards.list().find((c) => c.id === card.id)!,
      title: "Retitled",
      origin: { via: "file", edited: true },
    })
    assert.deepEqual(((await (await request(wholeUrl)).json()) as { card: unknown }).card, retitled)
    await install(card)
    // CLI runs the same fixtures through both local SQLite and --server HTTP.
    const local = open(join(dir, "tavern.db"))
    configure(local)
    local.close() // and with it the lock: the spawned commands open the library themselves
    const file = join(dir, "card.yaml"),
      source = join(dir, "notes.md"),
      out = join(dir, "candidate.yaml")
    writeFileSync(file, Bun.YAML.stringify(card))
    writeFileSync(source, "Paragraph one.")
    writeFileSync(join(dir, "card.scenario.yaml"), "steps: []")
    const bin = new URL("../bin/tavern.ts", import.meta.url).pathname
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, bin, "card", ...args], {
        env: { ...process.env, DATA: dir, MODEL: "" },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])
      assert.equal(code, 0, stderr)
      if (args[0] === "compile") assert.match(stderr, /scenario: (PASS|FAIL)/)
      return stdout
    }
    for (const remote of [[], ["--server", url]]) {
      // A failed scenario remains advisory: the remote candidate is still written.
      if (remote.length) writeFileSync(join(dir, "card.scenario.yaml"), "steps: invalid")
      fixture(good)
      await run(
        "compile",
        file,
        "--select",
        "fiction.setting",
        "--select",
        "greetings[0]",
        "--intent",
        "mechanism",
        "-o",
        out,
        ...remote,
      )
      assert.equal(blank(decodeCard(Bun.YAML.parse(await Bun.file(out).text()))), "")
      fixture([{ paragraphs: [0], to: "fiction.new" }])
      assert.equal(
        decodeCard(Bun.YAML.parse(await run("sort", file, source, ...remote))).fiction.at(-1)!.text,
        "Paragraph one.",
      )
      fixture([warning])
      assert.deepEqual(JSON.parse(await run("review", file, "--json", ...remote)), [warning])
    }
    // The author's blank is the author's: a candidate with it still in it is refused whole, by an install, by the
    // workshop's save and over HTTP, and the card on the shelf stands.
    assert.ok(
      result.diagnostics.some((d) => d.rule === "empty-text"),
      JSON.stringify(result.diagnostics),
    )
    assert.throws(() => lib.cards.install(result.candidate, { via: "file" }, { replace: true }), /empty-text/)
    assert.throws(() => lib.cards.save(card.id, result.candidate), /empty-text/)
    for (const rejected of [
      await install(result.candidate),
      await request(wholeUrl, "PUT", { card: result.candidate }),
    ]) {
      assert.equal(rejected.status, 400)
      assert.deepEqual(await rejected.json(), {
        message: "error empty-text theaters.close.text: author text is empty",
        code: "card-invalid",
        diagnostics: [
          {
            level: "error",
            rule: "empty-text",
            path: "theaters.close.text",
            message: "author text is empty",
          },
        ],
      })
    }
    assert.deepEqual(((await (await request(wholeUrl)).json()) as { card: unknown }).card, card)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    data.close()
    await mock.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
