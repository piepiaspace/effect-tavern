import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { scaffold } from "@effect-tavern/runtime/support/author.ts"
import { APP_DEFAULT_RECENT_TOKENS, windowBudget, WindowView } from "@effect-tavern/runtime/src/budget.ts"
import { Schema } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { run as tavern } from "../bin/tavern.ts"
import { config, type World } from "../src/cli/config.ts"
import { readEvents } from "../src/cli-host.ts"
import type { CliEvent } from "../src/cli-host.ts"
import { staticRoot } from "../src/start.ts"
import { app } from "../src/listener.ts"
import { node } from "../src/wire.ts"

const bin = new URL("../bin/tavern.ts", import.meta.url).pathname

// The settings: flag > TAVERN_* > the legacy name > default; the binary's library is ~/.tavern, source's ./.tavern.
test("The settings: flag > TAVERN_* > the legacy name > default; the binary's library is ~/.tavern", () => {
  const world = (env: Record<string, string>): World => ({
    env,
    home: "/home/p",
    cwd: "/work",
    out: { write: () => {} },
    err: { write: () => {} },
  })
  assert.equal(config({}, world({}), "binary").data, "/home/p/.tavern")
  assert.equal(config({}, world({}), "source").data, "/work/.tavern")
  assert.equal(config({}, world({ DATA: "lib" }), "binary").data, "/work/lib")
  assert.equal(config({}, world({ DATA: "/a", TAVERN_DATA: "/b" })).data, "/b")
  assert.equal(config({ data: "/c" }, world({ DATA: "/a", TAVERN_DATA: "/b" })).data, "/c")
  const bare = config({}, world({}))
  assert.deepEqual([bare.port, bare.bind, bare.lang, bare.json, bare.fake], [7777, "127.0.0.1", "zh", false, false])
  const phone = config({}, world({ PORT: "8080", HOST: "0.0.0.0", TAVERN_URL: "https://m" }))
  assert.deepEqual([phone.port, phone.bind, phone.mirror], [8080, "0.0.0.0", "https://m"])
  const named = world({ PORT: "1", TAVERN_PORT: "2", TAVERN_BIND: "::1", TAVERN_MIRROR: "https://n", TAVERN_URL: "x" })
  assert.deepEqual([config({}, named).port, config({}, named).bind, config({}, named).mirror], [2, "::1", "https://n"])
  assert.equal(config({ port: 3 }, named).port, 3)
  assert.throws(() => config({}, world({ PORT: "eighty" })), /PORT=eighty is not a port/)
  const set = config({}, world({ TAVERN_LANG: "en", MODEL: "fake", TAVERN_SERVER: "http://x" }))
  assert.deepEqual([set.lang, set.fake, set.server], ["en", true, "http://x"])
  assert.equal(config({ server: "http://y" }, world({ TAVERN_SERVER: "http://x" })).server, "http://y")
  assert.equal(set.version, "dev")
})

test("In process: run(argv, world) with the world's stdout and stderr as strings", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-cli-"))

  const inProcess = join(dir, "in-process")
  mkdirSync(inProcess)
  const run = async (argv: string[], env: Record<string, string> = {}) => {
    let out = ""
    let err = ""
    const code = await tavern(argv, {
      env: { DATA: join(inProcess, "library"), MODEL: "fake", ...env },
      home: inProcess,
      cwd: inProcess,
      out: { write: (s) => void (out += s) },
      err: { write: (s) => void (err += s) },
    })
    return { code, out, err }
  }
  const done = async (...argv: string[]) => {
    const result = await run(argv)
    assert.equal(result.code, 0, result.err)
    return result.out
  }
  {
    assert.equal(await done("--version"), "tavern dev\n")
    assert.equal(await done("-V"), "tavern dev\n")
    const help = await done("--help")
    assert.equal(await done(), help)
    assert.equal(await done("help", "start"), await done("start", "-h"))
    assert.equal((await run(["serve"])).code, 2)
    assert.equal((await run(["--port", "7777"])).code, 2)
    for (const word of ["start", "card", "depot", "story", "agent", "play", "--data", "--server", "--json"])
      assert.ok(help.includes(word), word)
    for (const absent of ["--wizard", "--log-level", "--completions"]) assert.ok(!help.includes(absent), absent)
    assert.match(await done("card", "--help"), /unroll/)
    // card view --views through the whole tree: offline, no library opened or written
    {
      const ferry = new URL("../../../samples/ferry/ferry.yaml", import.meta.url).pathname
      const library = join(inProcess, "views-library")
      const viewed = await run(["card", "view", ferry, "--views"], { DATA: library })
      assert.equal(viewed.code, 0, viewed.err)
      assert.match(viewed.out, /ferry_hud \(沧江渡口风物栏\) \[inline\/latest, height 124px\]: mounted/)
      assert.ok(!existsSync(library))
      const refused = await run(["card", "view", ferry, "--views", "--stage", "record"])
      assert.deepEqual([refused.code, refused.out], [1, ""])
      assert.match(refused.err, /✗ --stage shapes a stage's document, which --views does not print/)
      assert.equal((await run(["card", "view", ferry, "--views", "--step", "x"])).code, 2)
      const helped = await done("card", "view", "--help")
      for (const flag of ["--views", "--scenario", "--step"]) assert.ok(helped.includes(flag), flag)
    }
    // a wrong command line: exit 2, what was wrong on stderr, nothing on stdout
    const wrong = await run(["story", "list", "--bogus"])
    assert.equal(wrong.code, 2)
    assert.equal(wrong.out, "")
    assert.match(wrong.err, /--bogus[^]*> tavern story list --help/)
    assert.equal((await run(["story", "drop", "1"])).code, 2)
    // `help` is --help, for the root and for a group
    const helped = await run(["help"])
    assert.deepEqual([helped.code, helped.out], [0, (await run(["--help"])).out])
    assert.equal((await run(["help", "card"])).out, (await run(["card", "--help"])).out)
    // files are read against the world's directory
    assert.match(await done("card", "init", "one"), /Created one\.yaml/)
    assert.ok(existsSync(join(inProcess, "one.yaml")))
    await done("card", "check", "one.yaml")
    assert.deepEqual(JSON.parse(await done("card", "install", "one.yaml", "--json")), { id: "one", installed: true })
    assert.ok(existsSync(join(inProcess, "library", "tavern.db")))
    // --json and --data anywhere, before or after the command
    assert.equal(JSON.parse(await done("--json", "card", "list"))[0].id, "one")
    const elsewhere = join(inProcess, "elsewhere")
    assert.deepEqual(JSON.parse(await done("--data", elsewhere, "story", "list", "--json")), [])
    assert.ok(existsSync(join(elsewhere, "tavern.db")))
    const { id } = JSON.parse(await done("story", "new", "one", "--json"))
    assert.equal(JSON.parse(await done("story", "list", "--json"))[0].id, id)
    // the policy as stored, and the plan a line at the head would run as the story's view carries it
    const told = async (...set: string[]) => JSON.parse(await done("story", "policy", String(id), ...set, "--json"))
    const policy = async (...set: string[]) => {
      const { plan: _, ...rest } = await told(...set)
      return rest
    }
    const fresh = await told()
    assert.deepEqual(fresh.policy, null)
    assert.deepEqual(fresh.plan.stages, {
      lookup: "agent",
      narrate: "direct",
      polish: "direct",
      record: "agent",
      theater: "direct",
      offstage: true,
      dream: "agent",
    })
    assert.ok(Object.values(fresh.plan.from).every((s) => s === "default"))
    const closed = await told("dream=off", "record=on")
    assert.deepEqual(closed.policy, { dream: false, record: true })
    assert.deepEqual(
      [closed.plan.stages.dream, closed.plan.from.dream, closed.plan.stages.record, closed.plan.from.record],
      ["off", "story", "agent", "story"],
    )
    assert.deepEqual(JSON.parse(await done("story", "list", "--json"))[0].policy, { dream: false, record: true })
    // one stage at a time: the rest stand; `card` hands a stage back to the card
    assert.deepEqual(await policy("record=off"), { id, policy: { dream: false, record: false } })
    for (const bad of ["record=direct", "record=agent", "offstage=agent", "lookup=true"])
      assert.equal((await run(["story", "policy", String(id), bad])).code, 2, bad)
    assert.deepEqual(await policy("record=card", "offstage=off"), { id, policy: { dream: false, offstage: false } })
    assert.equal(
      await done("story", "policy", String(id)),
      `Story ${id}\n` +
        "lookup\tcard\tagent\tdefault\n" +
        "narrate\tcard\tdirect\tdefault\npolish\tcard\tdirect\tdefault\n" +
        "record\tcard\tagent\tdefault\ntheater\tcard\tdirect\tdefault\n" +
        "offstage\toff\toff\tstory\ndream\toff\toff\tstory\n",
    )
    assert.deepEqual(await policy("dream=card", "offstage=card"), { id, policy: null })
    assert.equal((await run(["story", "policy", String(id), "dreaming=off"])).code, 2)
    assert.ok((await done("story", "--help")).includes("policy"))
    // the roles that make media by themselves: none until said, the card's for every story that says none itself
    const media = async (...args: string[]) => JSON.parse(await done(...args, "--json"))
    const [painter, voice] = ["companion:illustrator", "companion:voice"]
    const at = ["story", "media", String(id)]
    assert.deepEqual(await media(...at), { id, mediaAgents: [], from: "card" })
    assert.deepEqual(await media("card", "media", "one", painter), { id: "one", mediaAgents: [painter] })
    assert.deepEqual(await media(...at), { id, mediaAgents: [painter], from: "card" })
    assert.deepEqual(await media(...at, "none"), { id, mediaAgents: [], from: "story" })
    assert.equal(await done(...at, voice, painter), `Story ${id}\t${voice} ${painter}\tstory\n`)
    assert.equal((await run([...at, "builtin:narrator"])).code, 1)
    assert.deepEqual(await media(...at, "card"), { id, mediaAgents: [painter], from: "card" })
    assert.equal(await done("card", "media", "one", "none"), "Card one\tnone\n")
    assert.deepEqual(await media(...at), { id, mediaAgents: [], from: "card" })
    // The CLI edits one role at the revision it read. A stale reset cannot erase a newer edit.
    const narrator = "builtin:narrator"
    const agent = async (...args: string[]) => JSON.parse(await done("agent", ...args, "--json"))
    const roles = await agent("list")
    assert.deepEqual(roles.map((r: { definition: { id: string } }) => r.definition.id).sort(), [
      "builtin:author",
      "builtin:narrator",
      "builtin:sweep",
      "builtin:worldkeeper",
      "companion:illustrator",
      "companion:voice",
    ])
    const original = await agent("show", narrator)
    assert.equal(original.definition.id, narrator)
    assert.deepEqual(original.delta, {})
    assert.ok(original.instructions)
    const delta = { packs: { narrate: true } }
    const updated = await agent("set", narrator, JSON.stringify(delta), "--rev", original.revision)
    assert.deepEqual(updated.delta, delta)
    assert.notEqual(updated.revision, original.revision)
    assert.equal((await run(["agent", "set", narrator, "{}", "--rev", original.revision])).code, 1)
    assert.deepEqual((await agent("show", narrator)).delta, delta)
    assert.deepEqual((await agent("set", narrator, "{}")).delta, {})
    // the recent transcript's budget: the install's ceiling; a story shows its window
    const budget = async (...args: string[]) => JSON.parse(await done(...args, "--json"))
    assert.deepEqual(await budget("budget"), windowBudget({ defaultCeiling: APP_DEFAULT_RECENT_TOKENS }))
    assert.equal(await done("budget"), "ceiling\t64000 (default)\n")
    assert.deepEqual(await budget("budget", "20000"), windowBudget({ install: { ceiling: 20_000 } }))
    const { id: _, ...story } = await budget("story", "window", String(id))
    const window = Schema.decodeUnknownSync(WindowView)(story)
    assert.deepEqual(window, {
      budget: windowBudget({ install: { ceiling: 20_000 } }),
      cut: { tokens: window.cut.tokens, outside: 0 },
    })
    assert.ok(!("budget" in JSON.parse(await done("story", "list", "--json"))[0]))
    assert.equal(
      await done("story", "window", String(id)),
      `Story ${id}\nceiling\t20000 (install)\nwindow\t${window.cut.tokens}\n`,
    )
    assert.notEqual(
      (await run(["story", "window", String(id), "model"])).code,
      0,
      "a story keeps no ceiling of its own",
    )
    assert.deepEqual(await budget("budget", "none"), windowBudget({ install: { ceiling: null } }))
    assert.equal((await budget("budget", "default")).ceiling, 64_000)
    assert.equal(await done("budget", "none"), "ceiling\tnone (install)\n")
    assert.equal((await run(["budget", "lots"])).code, 2)
    assert.deepEqual(JSON.parse(await done("story", "remove", String(id), "--json")), { id, removed: true })
    // refused or failed: exit 1
    writeFileSync(join(inProcess, "bad.yaml"), "id: bad\n")
    const refused = await run(["card", "install", "bad.yaml"])
    assert.equal(refused.code, 1)
    // in plain words: the gate's own lines under one first line, and the shelf left as it was
    assert.match(
      refused.err,
      /^✗ bad 没有上架：卡片里有 \d 处要先改\n    fiction Missing key\n[^]*tavern card check bad\.yaml\n  书架上原来的 bad 没有被改动。\n$/,
    )
    const missing = await run(["play", "999999", "--input", "hello"])
    assert.equal(missing.code, 1)
    assert.match(missing.err, /no story 999999/)
    assert.equal((await run(["card", "check", "bad.yaml"])).code, 1)
    // nothing answers at --server: exit 3
    const nobody = await run(["story", "list", "--server", "http://127.0.0.1:9"])
    assert.equal(nobody.code, 3)
    assert.match(nobody.err, /连不上酒馆[^]*> /) // in plain words: what happened, why, the next step
    assert.doesNotMatch(nobody.err, /nothing answers/)
    // in-process, one open after another in one process: each command closed its library and let the lock go
    assert.ok(!existsSync(join(inProcess, "library", "tavern.db.lock")))
  }
  // As processes: the shared library, serve, --server and the terminal loop.
  const env = { ...process.env, DATA: dir, MODEL: "fake" }
  /** The command as a process of its own: for what only a process shows. */
  const spawned = async (...args: string[]) => {
    const child = Bun.spawn(["bun", bin, ...args], { cwd: dir, env, stdout: "pipe", stderr: "pipe" })
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    return { code, out, err }
  }
  /** The same command in this process, on the same directory. A process costs a cold start and shows nothing more. */
  const ran = (...args: string[]) => run(args, { DATA: dir })
  const ok = async (...args: string[]) => {
    const result = await ran(...args)
    assert.equal(result.code, 0, result.err)
    return result.out
  }
  const file = join(dir, "cli.yaml")
  writeFileSync(file, scaffold("cli"))
  let server: ReturnType<typeof Bun.spawn> | undefined
  /** The address a starting server's banner names on stderr (its 地址 row). */
  const announced = async (child: ReturnType<typeof Bun.spawn>) => {
    const reader = (child.stderr as ReadableStream<Uint8Array>).getReader()
    let text = ""
    while (!/http:\/\/\S+\n/.test(text)) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`serve exited: ${text}`)
      text += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    return /http:\/\/\S+/.exec(text)![0]
  }
  try {
    // A valid card file in the working directory does not install itself.
    assert.deepEqual(JSON.parse(await ok("card", "list", "--json")), [])
    await ok("card", "check", file)
    assert.deepEqual(JSON.parse(await ok("card", "install", file, "--json")), { id: "cli", installed: true })
    const { id: story } = JSON.parse(await ok("story", "new", "cli", "--json"))
    assert.equal(JSON.parse(await ok("story", "list", "--json"))[0].id, story)
    const numericFile = join(dir, "numeric.yaml")
    writeFileSync(numericFile, scaffold(String(story)))
    await ok("card", "install", numericFile)
    const numericEvents = (await ok("play", String(story), "--card", "--user", "阿青", "--input", "/greet", "--jsonl"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s))
    const numericId = numericEvents.find((e) => e.kind === "story").id
    assert.notEqual(numericId, story)
    assert.equal(JSON.parse(await ok("story", "export", String(numericId), "--json")).card.id, String(story))
    assert.deepEqual(JSON.parse(await ok("story", "remove", String(numericId), "--json")), {
      id: numericId,
      removed: true,
    })
    assert.match(await ok("story", "show", String(story)), /Story .*head root/)
    // The template can run unnamed, and --user selects a persona for this story.
    const turn = async (...flags: string[]) =>
      (await ok("play", String(story), ...flags, "--input", "hello", "--model", "fake", "--jsonl"))
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s))
    const unnamed = await turn()
    assert.ok(unnamed.some((e) => e.kind === "change" && e.node?.proseStatus === "generated"))
    const events = await turn("--user", "阿青")
    assert.ok(events.some((e) => e.kind === "delta"))
    assert.ok(events.some((e) => e.kind === "change" && e.node?.proseStatus === "generated"))
    const saved = JSON.parse(await ok("story", "export", String(story), "--format", "json"))
    assert.equal(saved.snapshot.nodes.length, 2)
    assert.match(await ok("story", "export", String(story)), /hello world/)
    await ok("play", String(story), "--input", "/greet")
    const before = JSON.parse(await ok("story", "show", String(story), "--json"))

    server = Bun.spawn(["bun", bin, "start", "--headless", "-p", "0"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const url = await announced(server)
    assert.match(url, /\/api$/)
    assert.equal((await fetch(url.replace(/\/api$/, "/"))).status, 404)
    const named = (await (await fetch(`${url}/card`, { headers: { "x-tavern-story": String(story) } })).json()) as {
      layer: { names: { user?: string } }
    }
    assert.equal(named.layer.names.user, "阿青")
    // Two processes on one directory: serve holds the library and says its address beside the lock; a command finds it
    // there, says it went through it, and its writes are the server's.
    const address = JSON.parse(readFileSync(join(dir, "tavern.db.address"), "utf8")) as { pid: number; url: string }
    assert.deepEqual(address, { pid: server.pid, url: url.replace(/\/api$/, "") })
    assert.equal(readFileSync(join(dir, "tavern.db.lock"), "utf8"), String(server.pid))
    const found = await spawned("story", "list", "--json")
    assert.equal(found.code, 0, found.err)
    assert.equal(found.err, `经由正在运行的酒馆 ${address.url}\n`)
    assert.equal(JSON.parse(found.out)[0].id, story)
    const second = join(dir, "second.yaml")
    writeFileSync(second, scaffold("second"))
    await ok("card", "install", second)
    assert.ok(((await (await fetch(`${url}/cards`)).json()) as { id: string }[]).some((c) => c.id === "second"))
    const foundInProcess = await run(["card", "list", "--json"], { DATA: dir })
    assert.equal(foundInProcess.code, 0, foundInProcess.err)
    assert.ok((JSON.parse(foundInProcess.out) as { id: string }[]).some((c) => c.id === "second"))
    // a turn through the server, the same kinds of events as one in-process
    const through = (await ok("play", String(story), "--input", "through", "--jsonl"))
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s).kind as string)
    assert.ok(through.includes("delta") && through.at(-2) === "change" && through.at(-1) === "synced", through.join())
    const now = JSON.parse(await ok("story", "show", String(story), "--json"))
    assert.equal(now.nodes.length, before.nodes.length + 1)
    // a second serve on the same directory is not an error: it says one runs, and where
    const twice = await spawned("start", "--headless", "-p", "0")
    assert.equal(twice.code, 0, twice.err)
    assert.ok(twice.err.startsWith(`✓ 酒馆已经在运行\n  地址  ${address.url}\n`), twice.err)
    assert.equal(twice.out, "")
    // --server names the same one; before or after the command
    assert.deepEqual(JSON.parse(await ok("story", "show", String(story), "--json", "--server", url)), now)
    const remoteAgent = async (...args: string[]) => JSON.parse(await ok("--server", url, "agent", ...args, "--json"))
    const sweep = "builtin:sweep"
    const custom = { userAdditions: "Use a short title.", effort: "low" }
    const changed = await remoteAgent("set", sweep, "--work", "title", JSON.stringify(custom))
    const shown = await remoteAgent("show", sweep, "--work", "title")
    assert.deepEqual([shown.agent, shown.work, shown.settings], [sweep, "title", custom])
    assert.deepEqual(changed.delta, { works: { title: custom } })
    assert.equal(changed.receipts[0].summary, "Sweep: title effort, title userAdditions")
    assert.equal(shown.revision, changed.revision)
    assert.ok(shown.instructions.system.includes(custom.userAdditions))
    assert.deepEqual((await remoteAgent("set", sweep, "{}", "--rev", shown.revision)).delta, {})
    const doCommand = JSON.stringify({ kind: "advance", input: { text: "command" }, expectedRevision: now.revision })
    const commandEvents = (await ok("story", "do", String(story), doCommand, "--json"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).kind as string)
    assert.ok(commandEvents.includes("change"), commandEvents.join())
    const afterCommand = JSON.parse(await ok("story", "show", String(story), "--json"))
    const staleCommand = await ran("story", "do", String(story), doCommand, "--json")
    assert.equal(staleCommand.code, 1)
    assert.match(staleCommand.err, /stale|过期/i)
    // a command that is not JSON, or no command of the story's, is the caller's mistake, not the tavern's
    for (const [bad, said] of [
      ["greet", /not JSON/],
      ['{"kind":"nope"}', /not one of the story's commands/],
    ] as const) {
      const refused = await ran("story", "do", String(story), bad)
      assert.equal(refused.code, 1)
      assert.match(refused.err, said)
      assert.doesNotMatch(refused.err, /内部错误|Internal error/)
    }
    assert.deepEqual(JSON.parse(await ok("story", "show", String(story), "--json")), afterCommand)
    await ok("--server", url, "card", "install", file)
    const remote = Number(await ok("story", "new", "cli", "--server", url))
    await ok("play", String(remote), "--server", url, "--input", "remote hello", "--jsonl")
    assert.match(await ok("story", "export", String(remote), "--server", url), /remote hello/)
    const readCommand = async (command: string, kind: string) => {
      const output = await ok("play", String(remote), "--server", url, "--input", command, "--jsonl")
      const result = JSON.parse(output.trimEnd().split("\n").at(-1)!)
      assert.equal(result.kind, kind)
      return result.value
    }
    const playArgs = ["play", String(remote), "--server", url, "--jsonl", "--input"]
    const typo = await ran(...playArgs, '/notes {"key":"地点/河","summaries":"misspelled"}')
    assert.equal(typo.code, 1)
    assert.match(typo.err, /Invalid turn action/)
    await ok(...playArgs, '/notes {"key":"地点/河","summary":"a river","body":"It runs north."}')
    assert.equal((await readCommand("/notes", "notes"))[0].key, "地点/河")
    assert.deepEqual(await readCommand("/notes 地点/河", "note"), { key: "地点/河", body: "It runs north." })
    await ok(...playArgs, "/forget 地点/河")
    assert.deepEqual(await readCommand("/notes", "notes"), [])
    assert.deepEqual(await readCommand("/dream", "notes"), [])
    const kept = await ran(...playArgs, "/dream")
    assert.equal(kept.code, 1) // nothing new since
    await ok(...playArgs, "/checkout root")
    const tree = await readCommand("/tree", "tree")
    assert.equal(tree.head, null)
    assert.deepEqual(
      tree.nodes.map((n: { input: { text: string } }) => n.input.text),
      ["remote hello"],
    )
    assert.deepEqual((await readCommand("/context", "context")).state, {})
    assert.equal((await readCommand("/detail 0", "detail")).id, 0)
    assert.deepEqual(JSON.parse(await ok("story", "remove", String(remote), "--server", url, "--json")), {
      id: remote,
      removed: true,
    })
    // the server's refusal in its own words, not its JSON body
    const gone = await ran("story", "show", String(remote), "--server", url)
    assert.equal(gone.code, 1)
    assert.doesNotMatch(gone.err, /^\{|"error"/)
    const invalid = await fetch(`${url}/cards`, { method: "POST", body: JSON.stringify({ id: "bad" }) })
    assert.equal(invalid.status, 400)
    server.kill("SIGTERM")
    assert.equal(await server.exited, 0)
    server = undefined
    // stopped: its address and its lock are gone, and the next command opens the library itself, saying nothing
    assert.ok(!existsSync(join(dir, "tavern.db.address")))
    assert.ok(!existsSync(join(dir, "tavern.db.lock")))
    const alone = await ran("story", "list", "--json")
    assert.deepEqual([alone.code, alone.err, JSON.parse(alone.out).length], [0, "", 1])
    // Starting with PORT honors it, the trace carries the call bodies, and it shuts down cleanly.
    {
      server = Bun.spawn(["bun", bin, "start"], {
        cwd: dir,
        env: { ...env, PORT: "0" },
        stdout: "pipe",
        stderr: "pipe",
      })
      // the page's address when the client build is there, the API's when it is not
      const api = (await announced(server)).replace(/\/api$/, "") + "/api"
      const headers = { "x-tavern-story": String(story) }
      const trace = await (await fetch(`${api}/nodes/0/trace`, { headers })).json()
      assert.ok(trace.length > 0)
      for (const call of trace) {
        assert.ok(call.msgs.length > 0)
      }
      server.kill("SIGTERM")
      assert.equal(await server.exited, 0)
      server = undefined
    }
    // The terminal loop accepts a pipe; no raw-mode input is needed.
    const child = Bun.spawn(["bun", bin, "play", String(story), "--jsonl"], {
      cwd: dir,
      env,
      stdin: new Blob(["/note continue\r\n/tree\r\n/quit\r\n"]),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    assert.equal(code, 0, err)
    assert.ok(
      out
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s))
        .some((e) => e.kind === "tree"),
    )
    const cliCard = Bun.YAML.parse(scaffold("cli")) as Record<string, unknown>
    cliCard.lore = [{ id: "guide", text: "Follow the river.", access: { model: false, player: true } }]
    writeFileSync(file, Bun.YAML.stringify(cliCard))
    await ok("card", "install", file)
    await ok("play", String(story), "--input", "/pin card:guide Follow  the river", "--jsonl")
    const pinned = JSON.parse(await ok("story", "export", String(story), "--json"))
    const pinnedTurn = pinned.snapshot.nodes.at(-1)
    assert.deepEqual(pinnedTurn.input, { text: "Follow  the river", invoke: ["card:guide"] })
    assert.ok(pinnedTurn.deliveries.some((item: { resourceId: string }) => item.resourceId === "card:guide"))
    // An invocation-only /pin turn succeeds without extra text.
    await ok("play", String(story), "--input", "/pin card:guide", "--jsonl")
    const pinOnly = JSON.parse(await ok("story", "export", String(story), "--json")).snapshot.nodes.at(-1)
    assert.deepEqual(pinOnly.input, { text: "", invoke: ["card:guide"] })
    assert.ok(pinOnly.deliveries.some((item: { resourceId: string }) => item.resourceId === "card:guide"))
    // A failing piped line stops all already-buffered later mutations, for command and turn failures.
    for (const [bad, reason] of [
      ["/badcmd", /unknown command/],
      ["/pin card:missing Look", /not invocable/],
    ] as const) {
      const prior = JSON.parse(await ok("story", "show", String(story), "--json"))
      const pipe = Bun.spawn(["bun", bin, "play", String(story), "--jsonl"], {
        cwd: dir,
        env,
        stdin: new Blob([`/act before\n${bad}\n/act AFTER-ERROR\n`]),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [status, output, error] = await Promise.all([
        pipe.exited,
        new Response(pipe.stdout).text(),
        new Response(pipe.stderr).text(),
      ])
      assert.equal(status, 1, error)
      assert.match(error, reason)
      assert.doesNotMatch(output, /AFTER-ERROR/)
      const after = JSON.parse(await ok("story", "show", String(story), "--json"))
      assert.equal(after.nodes.length, prior.nodes.length + 1)
    }
    // Missing client build gives pure API routing; a built index opts static serving in.
    const dist = join(dir, "client-dist")
    assert.equal(staticRoot(dist), undefined)
    const api = createServer(
      node(app(async () => new Response("api"), { dist: staticRoot(dist), bind: "127.0.0.1", hosts: [], lang: "en" })),
    )
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve))
    try {
      const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
      assert.equal(await (await fetch(origin + "/api")).text(), "api")
      assert.equal(await (await fetch(origin + "/")).text(), "not found")
      assert.equal((await fetch(origin + "/missing.js")).status, 404)
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()))
    }
    mkdirSync(dist)
    writeFileSync(join(dist, "index.html"), "built")
    assert.equal(staticRoot(dist), dist)
  } finally {
    server?.kill()
    if (server) await server.exited
    rmSync(dir, { recursive: true, force: true })
  }
})

test("A byte at a time, including a multibyte character, CRLF and an attach snapshot", async () => {
  const bytes = new TextEncoder().encode(
    'event: attach\r\ndata: {"phase":null,"draft":null}\r\n\r\nevent: error\ndata: {"kind":"error","phase":"narrate","message":"错误"}\n\n',
  )
  await readEvents(
    new Response(
      new ReadableStream({
        start(c) {
          for (const byte of bytes) c.enqueue(new Uint8Array([byte]))
          c.close()
        },
      }),
    ),
    (e) => got.push(e),
  )
  assert.deepEqual(got, [
    { kind: "attach", phase: null, draft: null },
    { kind: "error", phase: "narrate", message: "错误" },
  ])
  for (const partial of [
    'data: {"kind":"change"}',
    'event: attach\ndata: {"phase":null,"draft":null}\n',
    "event: delta\n",
  ])
    await assert.rejects(
      readEvents(new Response(partial), () => {}),
      /incomplete event stream/,
    )
  // Mid-stream invalid JSON or emit failure on an open SSE response cancels the upstream stream.
  {
    let cancelCalls = 0
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: {bad-json\n\n"))
      },
      cancel() {
        cancelCalls++
      },
    })
    await assert.rejects(
      readEvents(new Response(body), () => {}),
      (err) => err instanceof SyntaxError,
    )
    assert.equal(cancelCalls, 1)
  }
  {
    let cancelCalls = 0
    const boom = new Error("cli emit failed")
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes)
      },
      cancel() {
        cancelCalls++
      },
    })
    await assert.rejects(
      readEvents(new Response(body), () => {
        throw boom
      }),
      (err) => err === boom,
    )
    assert.equal(cancelCalls, 1)
  }
})

const got: CliEvent[] = []
