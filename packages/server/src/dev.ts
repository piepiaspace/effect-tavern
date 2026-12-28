// The developer's session: the library's own shelf (shelf.ts; a new library has no card until one is installed, from a
// file, the workshop or a card library) on the local Anthropic connection, or on a scripted
// model (MODEL=fake) that answers every stage well enough to drive the client; served in inspector mode. The library
// (data.ts) is `tavern.db` under DATA, by default .dev/ at the repo root, so Vite re-evaluating this module after a
// runtime/server edit, or a restart, keeps the stories; a second process on the same DATA fails fast on the lock
// (data.ts `lock`); a `tavern` command on the same DATA reaches this session by the address the Vite plugin announces
// (`announce` below, reach.ts). No card is bound: each request names its story and the story its card. An empty story opens on no
// greeting: the player picks one on the card page (a greet is a root, and one picked on the server would stay as an
// orphan root beside the player's). Which model runs each stage is the library's routing (the settings page);
// MODEL=fake puts the scripted model over it. This module is the environment's entry: it reads the environment and
// opens the store, tavern.ts builds the tavern from what it read.
import { bind, fake, fakeText, type FakeCall, type CompileOptions } from "@effect-tavern/provider"
import { localAnthropic, localAnthropicKey } from "@effect-tavern/provider/src/dev.ts"
import { defaultAnswer, readStage } from "@effect-tavern/runtime/support/script.ts"
import { prepareSandboxSync, type RunCodeModeEffect } from "@effect-tavern/runtime/src/sandbox/index.ts"
import { HatId } from "@effect-tavern/runtime/src/ids.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import { mkdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"
import { announce as announceAt, local } from "./announce.ts"
import { open } from "./data.ts"
import { fsMediaCas } from "./media-cas-fs.ts"
import { fsLocalDepot } from "./read-source-dir.ts"
import { levels, openLogbook, type Level } from "./logbook.ts"
import { outbound } from "./proxy-host.ts"
import { refresh } from "./names.ts"
import { hostNames } from "./cli/config.ts"
import { refuse, type Gate } from "./request-gate.ts"
import { tavern } from "./tavern.ts"
import { node } from "./wire.ts"

// a compiled binary (bun build --compile) has no checkout around it: its library lives where it is run
const dir =
  Bun.env["TAVERN_DATA"] ||
  Bun.env["DATA"] ||
  (import.meta.url.includes("$bunfs") ? `${process.cwd()}/.dev` : resolve(import.meta.dirname, "../../../.dev"))
mkdirSync(dir, { recursive: true })
const data = open(`${dir}/tavern.db`)
// HAT=<id> puts a library Hat on the Narrator, as Settings → Agents would
if (Bun.env["HAT"])
  data.agents.write("builtin:narrator", {
    ...data.agents.read("builtin:narrator"),
    hat: HatId.make(Bun.env["HAT"]),
  })
void refresh(data) // the model-name table, in the background: startup never waits on models.dev
/** The library's pool of card files beside it, as the host keeps it (host.ts): Vite answers /__media/ from it. */
export const media = fsMediaCas(join(dir, "cas"))

let n = 0
/** A slow scripted narration gives the player time to exercise Stop while prose streams. */
const answer = (o: FakeCall) => {
  // a hat's wrap (#220) moves the request's text into the delivery tool's description: read it there too
  const tools = (o.tools ?? []).flatMap((t) => (t.type === "function" ? [t] : []))
  const text = [...o.prompt.map(fakeText), ...tools.map((t) => t.description ?? "")].join("\n")
  const doc = readStage(o)
  const demo = text.includes("重写")
  switch (doc.phase) {
    case "lookup":
      return { ...defaultAnswer(doc), delay: demo ? 1500 : 0 } // room to stop before the first character
    case "record": {
      // canned rows for the starter pack's products (runtime starter-pack.ts); any other product decodes to nothing here
      const canned: Record<string, unknown> = {
        inner: "对方垂眼看着桌面，心里在想你究竟是从哪里听来这件事的。",
        options: [
          "我把带来的东西放在桌上：「我是来还这个的。」",
          "「既然不愿多说，那就换个问法。」我往前走了一步。",
          "我看着门外，轻声问：「这里以前住过别人吗？」",
          "我点了点头：「今天打扰了，改日再来。」",
        ],
      }
      return { ...defaultAnswer(doc, canned), delay: demo ? 1000 : 0 }
    }
    case "narrate": {
      // under a hat's tool delivery the one function tool is the delivery tool: answer through it, as a model would
      const through = (r: { text: string; delay: number }) =>
        tools[0] ? { text: "", toolCalls: [{ name: tools[0].name, input: { text: r.text } }], delay: r.delay } : r
      return through({
        text: `第${++n}段。雨刚停，屋檐上的水还在一滴一滴往下落。${"对方站在三步开外，没有说话，目光落在你带来的东西上。".repeat(demo ? 6 : 2)}`,
        delay: demo ? 120 : 20,
      })
    }
    default:
      return defaultAnswer(doc)
  }
}

/** The environment's model, in force for any stage the routing row does not name: the local Anthropic key, when the
 *  machine has one. */
const live = async () => {
  const conn = await localAnthropic()
  if (!conn) return undefined
  return (_phase: string, onExchange?: CompileOptions["onExchange"]) =>
    bind(
      { ...conn, effort: "low" },
      {
        onExchange,
        fetch: (input, init) => outbound(input, init, conn.proxy ?? data.network.read() ?? undefined),
        secrets: () => data.secrets.list().map((s) => s.value),
      },
    )
}
const scripted = Bun.env["MODEL"] === "fake"
const scriptedModel = scripted && fake(answer)
const model = scriptedModel ? () => scriptedModel : await live()

let devSandbox: ReturnType<typeof prepareSandboxSync> | undefined
const getDevSandbox = () => {
  if (!devSandbox) {
    const require = createRequire(import.meta.url)
    const bytes = readFileSync(require.resolve("quickjs-wasi/quickjs.wasm"))
    const workerUrl = new URL("./sandbox-worker.ts", import.meta.url)
    devSandbox = prepareSandboxSync(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
      worker: () => new Worker(workerUrl, { type: "module" }),
    })
  }
  return devSandbox
}
const preparePure = (source: string): PureInvoker => getDevSandbox().preparePure(source)
const runCodeModeEffect: RunCodeModeEffect = (script, tools, signal, policy) =>
  getDevSandbox().runCodeModeEffect(script, tools, signal, policy)

const lang = Bun.env["TAVERN_LANG"] === "en" ? "en" : "zh"
const hosts = hostNames(Bun.env["TAVERN_HOSTS"])
/** Who may reach this session over Vite's port (request-gate.ts), by the address Vite binds (the plugin hands it over on
 *  each request): the names a `tavern start` answers to, TAVERN_HOSTS read the same way. Vite's /__media/ middleware
 *  passes its requests through it too. */
export const gate = (bind: string): Gate => ({ bind, hosts, lang })

const key = await localAnthropicKey()
const { handler: wire } = tavern({
  data,
  model,
  pinned: scripted, // MODEL=fake scripts every stage, whatever the routing says
  ...(key && { seed: { key } }), // a first start puts the local key in the vault (tavern.ts `seed`)
  scripted,
  page: true, // Vite serves it
  preparePure,
  runCodeModeEffect,
  media,
  localDepot: fsLocalDepot,
  // a guest on Vite's terminal: finished turns and failures only (logbook.ts), its file beside the library
  logbook: openLogbook({
    guest: true,
    dir: `${dir}/log`,
    lang,
    ...(levels.includes(Bun.env["TAVERN_LOG"] as Level) && { level: Bun.env["TAVERN_LOG"] as Level }),
  }),
})
/** What Vite's mount calls (packages/client/vite.config.ts), behind the gate a listener puts in front of /api. */
export const handler = (bind: string) => node(async (request) => refuse(request, "api", gate(bind)) ?? wire(request))
/** Says where Vite listens, beside this library's lock, so `tavern` commands on this data directory reach the dev
 *  session by themselves (reach.ts); the answer withdraws it. The plugin calls it once Vite's server listens. */
export const announce = (at: { address: string; port: number }, scheme: "http" | "https" = "http") =>
  announceAt(dir, local(at, scheme), { dev: true })
