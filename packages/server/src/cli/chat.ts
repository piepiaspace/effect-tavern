// `tavern chat`: the free chats (#352) on the tavern the command reaches (src/reach.ts), the same routes as a client's and
// the SDK's (cli-host-chats.ts): `new` opens one by its first line and `send` adds a line, each printing the reply as
// it is written; `list` (or `--search`), `show`, `branches` (and a checkout), `retry`, `settings` (shown, or
// `key=value` set), `stop`, `answer`, `rename`, `star`, `remove`, `export`. A tool call the chat's scope asks
// about is asked of the person at a terminal (y/n on stderr); with no terminal nobody is asked and the call is refused
// (fail-closed): `tavern chat answer` answers from elsewhere, a run another reader holds. `--json` prints a run's frames
// as JSON lines (runtime chat-protocol.ts `ChatFrame`) and every other answer as one JSON value.
import { ChatSettingsPatch, type ChatSettings, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatFrame, ChatWireCommand } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { NodeId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import { Answered, InvalidRequest } from "../errors.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

const decodePatch = Schema.decodeUnknownSync(ChatSettingsPatch)
const chatId = Argument.Int("id").pipe(Argument.withDescription("numeric chat id"))
const words = (name: string, what: string) =>
  Argument.String(name).pipe(Argument.withDescription(what), Argument.variadic({ min: 1 }))

const settingKeys =
  "model, system, effort, hat, pack, agent-prompt, auto-apply, external-mcp, temperature, top-p, max-output-tokens, window"

/** A `key=value` of `settings` as the patch it is; `default` (or an empty value) takes the setting off. */
const settingOf = (kv: string, sampling?: ChatSettings["sampling"]): ChatSettingsPatch => {
  const at = kv.indexOf("=")
  if (at < 1) throw new InvalidRequest({ message: `${kv} is not key=value` })
  const key = kv.slice(0, at)
  const v = kv.slice(at + 1)
  const off = v === "" || v === "default" || v === "none"
  const pair = (s: string) => {
    const [provider, ...model] = s.split("/")
    if (!provider || !model.length) throw new InvalidRequest({ message: `model=${s} is not provider/model` })
    return { provider, model: model.join("/") }
  }
  const value = off ? null : v
  let raw: unknown
  switch (key) {
    case "external-mcp":
      raw = { externalMcp: off ? null : v.split(",") }
      break
    case "model":
      raw = { model: off ? null : pair(v) }
      break
    case "system":
      raw = { systemPrompt: value }
      break
    case "agent-prompt":
      raw = { agentPrompt: value }
      break
    case "auto-apply":
      raw = { autoApply: v === "true" ? true : v === "false" ? false : value }
      break
    case "window":
      raw = { window: off ? null : { ceiling: Number(v) } }
      break
    case "temperature":
    case "top-p":
    case "max-output-tokens": {
      const field = key === "top-p" ? "topP" : key === "temperature" ? "temperature" : "maxOutputTokens"
      const next = { ...sampling }
      if (off) delete next[field]
      else next[field] = Number(v)
      raw = { sampling: next }
      break
    }
    case "effort":
    case "hat":
    case "pack":
      raw = { [key]: value }
      break
    default:
      throw new InvalidRequest({ message: `no setting ${key} (${settingKeys})` })
  }
  try {
    return decodePatch(raw)
  } catch {
    throw new InvalidRequest({ message: `${kv}: not a value of ${key}` })
  }
}

/** Sampling is replaced as a whole on the wire. Merge the controls named here against one revision. */
const patchOf = (settings: ChatSettings, values: readonly string[]): ChatSettingsPatch =>
  values.reduce<ChatSettingsPatch>(
    (patch, kv) => ({
      ...patch,
      ...settingOf(kv, patch.sampling ?? settings.sampling),
    }),
    {},
  )

const settingLines = (s: ChatSettings) => [
  `model\t${s.model ? `${s.model.provider}/${s.model.model}` : "default"}`,
  `system\t${s.systemPrompt ? JSON.stringify(s.systemPrompt) : "none"}`,
  `effort\t${s.effort ?? "default"}`,
  `temperature\t${s.sampling?.temperature ?? "default"}`,
  `top-p\t${s.sampling?.topP ?? "default"}`,
  `max-output-tokens\t${s.sampling?.maxOutputTokens ?? "default"}`,
  `window\t${s.window?.ceiling ?? "default"}`,
  `mode\t${s.mode ?? "playground"}`,
  `hat\t${s.hat ?? "none"}`,
  `pack\t${s.pack ?? "none"}`,
  `agent-prompt\t${s.agentPrompt ? JSON.stringify(s.agentPrompt) : "none"}`,
  "external-mcp\t" + (s.externalMcp ?? []).join(","),
  `auto-apply\t${s.autoApply ?? false}`,
]
const prose = (t: ChatTurn) =>
  t.steps
    .flatMap((s) => s.parts)
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("")
const toolLines = (t: ChatTurn) =>
  t.steps.flatMap((s) =>
    s.parts.flatMap((p) => (p.type === "tool-call" ? [`  ↳ ${p.call.name}: ${p.call.status}`] : [])),
  )
/** The line from the root to `head`, oldest first. */
const line = (nodes: readonly ChatTurn[], head: number | null) => {
  const by = new Map(nodes.map((n) => [n.id as number, n]))
  const out: ChatTurn[] = []
  for (let n = head === null ? undefined : by.get(head); n; n = n.parent === null ? undefined : by.get(n.parent))
    out.unshift(n)
  return out
}

export const chatCommand = <R>(world: World, hosted: Hosted<R>) => {
  const out = (s: string) => world.out.write(s)
  const say = (s: string) => world.err.write(`${s}\n`)
  const person = () => (world.terminal?.in && world.terminal.err && world.ask) || undefined

  /** A run's frames, printed as they come: the reply on stdout, the rest on stderr; each question asked of the person
   *  when there is one. Throws the turn's failure once the stream ends. */
  const running = async (
    c: Config,
    id: () => StoryId | undefined,
    go: (answers: boolean, emit: (f: ChatFrame) => void) => Promise<void>,
    host: CliHost,
  ) => {
    const ask = person()
    let wrote = false
    let last: ChatTurn | undefined
    let failure: Extract<ChatFrame, { kind: "error" }> | undefined
    let asking = Promise.resolve()
    await go(!!ask && !c.json, (f) => {
      if (c.json) out(`${JSON.stringify(f)}\n`)
      if (f.kind === "change" && f.node) last = f.node
      if (f.kind === "error") failure = f
      if (c.json) return
      if (f.kind === "created") say(c.lang === "en" ? `chat ${f.conversation}` : `对话 ${f.conversation}`)
      else if (f.kind === "text") {
        out(f.text)
        wrote = true
      } else if (f.kind === "tool-end") say(`${wrote ? "\n" : ""}  ↳ ${f.call.name}: ${f.call.status}`)
      else if (f.kind === "answered" && !f.answered) say("  ↳ refused: nobody to ask")
      else if (f.kind === "ask" && ask) {
        const { runId, ask: question, question: q } = f
        asking = asking.then(async () => {
          world.err.write(
            `${wrote ? "\n" : ""}${q.title} (${q.op}, ${q.because}) ${JSON.stringify(q.input)} — allow? [y/N] `,
          )
          const typed = ((await ask()) ?? "").trim().toLowerCase()
          const chat = id()
          if (chat !== undefined)
            await host.chats.answer(chat, { runId, ask: question, approve: ["y", "yes", "是"].includes(typed) })
        })
      }
    })
    await asking
    if (wrote) out("\n")
    if (failure)
      throw new Answered({ status: 502, message: failure.message, ...(failure.code && { code: failure.code }) })
    if (last?.status === "failed")
      throw new Answered({
        status: 502,
        message: last.fault?.message ?? "the turn failed",
        ...(last.fault?.code && { code: last.fault.code }),
      })
  }
  const command = (host: CliHost, c: Config, id: StoryId, cmd: ChatWireCommand) =>
    running(
      c,
      () => id,
      (answers, emit) => host.chats.command(id, cmd, answers, emit),
      host,
    )

  const settingsFlags = {
    system: Flag.String("system").pipe(Flag.withDescription("playground system instructions"), Flag.optional),
    model: Flag.String("model").pipe(
      Flag.withDescription("provider/model, as the tavern's settings name it"),
      Flag.optional,
    ),
    mode: Flag.Literals("mode", ["playground", "agent"]).pipe(
      Flag.withDescription("playground (default) or agent with built-in tools"),
      Flag.optional,
    ),
    temperature: Flag.String("temperature").pipe(Flag.withDescription("sampling temperature"), Flag.optional),
    topP: Flag.String("top-p").pipe(Flag.withDescription("nucleus sampling probability"), Flag.optional),
    maxOutputTokens: Flag.Int("max-output-tokens").pipe(Flag.withDescription("maximum response tokens"), Flag.optional),
    window: Flag.Int("window").pipe(Flag.withDescription("recent conversation token ceiling"), Flag.optional),
    effort: Flag.String("effort").pipe(Flag.withDescription("reasoning effort"), Flag.optional),
    hat: Flag.String("hat").pipe(Flag.withDescription("playground hat id"), Flag.optional),
    pack: Flag.String("pack").pipe(Flag.withDescription("playground pack id"), Flag.optional),
    externalMcp: Flag.String("external-mcp").pipe(
      Flag.withDescription("Comma-separated server IDs for Agent"),
      Flag.optional,
    ),
    agentPrompt: Flag.String("agent-prompt").pipe(Flag.withDescription("agent instructions"), Flag.optional),
    autoApply: Flag.Boolean("auto-apply").pipe(
      Flag.withDescription("allow agent settings changes without confirmation"),
      Flag.withDefault(false),
    ),
  }

  return Command.make("chat").pipe(
    Command.withDescription(
      "Free chats: new, send, list, show, branches, retry, settings, stop, answer, rename, star, remove, export",
    ),
    Command.withSubcommands([
      Command.make(
        "new",
        { text: words("text", "the first line"), ...settingsFlags },
        ({ text, mode, autoApply, externalMcp, agentPrompt, topP, maxOutputTokens, ...flags }) =>
          hosted(async (host, c) => {
            const args = {
              ...flags,
              "external-mcp": externalMcp,
              "agent-prompt": agentPrompt,
              "top-p": topP,
              "max-output-tokens": maxOutputTokens,
            }
            const patch = {
              ...patchOf(
                {},
                Object.entries(args).flatMap(([name, opt]) => (opt._tag === "Some" ? [`${name}=${opt.value}`] : [])),
              ),
              ...(Option.isSome(mode) && { mode: mode.value }),
              ...(autoApply && { autoApply }),
            }
            const settings = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== null)) as ChatSettings
            let id: StoryId | undefined
            await running(
              c,
              () => id,
              (answers, emit) =>
                host.chats.open(
                  { input: { text: text.join(" ") }, settings, requestId: crypto.randomUUID() },
                  answers,
                  (f) => {
                    if (f.kind === "created") id = f.conversation
                    emit(f)
                  },
                ),
              host,
            )
          }),
      ).pipe(Command.withDescription("Open a chat by its first line and print the reply as it is written")),
      Command.make("send", { id: chatId, text: words("text", "the line") }, ({ id, text }) =>
        hosted((host, c) => command(host, c, StoryId.make(id), { kind: "send", input: { text: text.join(" ") } })),
      ).pipe(Command.withDescription("Send a line under the chat's head and print the reply")),
      Command.make(
        "list",
        {
          search: Flag.String("search").pipe(
            Flag.withDescription("only the chats whose lines hold this"),
            Flag.optional,
          ),
        },
        ({ search }) =>
          hosted(async (host, c) => {
            if (Option.isSome(search)) {
              const hits = await host.chats.search(search.value)
              out(c.json ? `${JSON.stringify(hits)}\n` : hits.map((h) => `${h.id}\t#${h.turn}\t${h.text}\n`).join(""))
              return
            }
            const rows = await host.chats.list()
            out(
              c.json
                ? `${JSON.stringify(rows)}\n`
                : rows
                    .map(
                      (r) =>
                        `${r.id}\t${r.starred ? "★" : ""}\t${r.title ?? r.first?.text.slice(0, 40) ?? ""}\t${r.turns} turns${r.busy ? "\tbusy" : ""}\n`,
                    )
                    .join(""),
            )
          }),
      ).pipe(Command.withDescription("List the chats (newest first), or search their lines")),
      Command.make("show", { id: chatId }, ({ id }) =>
        hosted(async (host, c) => {
          const v = await host.chats.get(StoryId.make(id))
          if (c.json) return out(`${JSON.stringify(v)}\n`)
          out(
            [
              `${v.chat.title ?? `Chat ${id}`}, head ${v.head ?? "root"}, revision ${v.revision}`,
              ...line(v.nodes, v.head).map((n) =>
                [
                  `#${n.id} [${n.status}]`,
                  ...n.input.text.split("\n").map((l) => `> ${l}`),
                  ...toolLines(n),
                  prose(n),
                ].join("\n"),
              ),
            ].join("\n\n") + "\n",
          )
        }),
      ).pipe(Command.withDescription("Print the chat's line at its head (the whole conversation with --json)")),
      Command.make(
        "branches",
        {
          id: chatId,
          node: Argument.Int("node").pipe(
            Argument.withDescription("move the head to this version's newest leaf"),
            Argument.optional,
          ),
        },
        ({ id, node }) =>
          hosted(async (host, c) => {
            const chat = StoryId.make(id)
            if (Option.isSome(node)) await command(host, c, chat, { kind: "checkout", node: NodeId.make(node.value) })
            const v = await host.chats.get(chat)
            const on = new Set(line(v.nodes, v.head).map((n) => n.id))
            out(
              c.json
                ? `${JSON.stringify({ head: v.head, nodes: v.nodes.map(({ id, parent, status, sibling }) => ({ id, parent, status, sibling })) })}\n`
                : v.nodes
                    .map(
                      (n) =>
                        `${on.has(n.id) ? "*" : " "} #${n.id} <- ${n.parent ?? "root"} [${n.status}${n.sibling ? `, ${n.sibling}` : ""}] ${n.input.text.split("\n")[0].slice(0, 40)}\n`,
                    )
                    .join(""),
            )
          }),
      ).pipe(Command.withDescription("Every version of the chat, the head's line starred; with a node, check it out")),
      Command.make(
        "retry",
        {
          id: chatId,
          node: Argument.Int("node").pipe(
            Argument.withDescription("the turn (the head when absent)"),
            Argument.optional,
          ),
        },
        ({ id, node }) =>
          hosted(async (host, c) => {
            const chat = StoryId.make(id)
            const at = Option.isSome(node) ? node.value : (await host.chats.get(chat)).head
            if (at === null) throw new InvalidRequest({ message: `chat ${id} has no turn to retry` })
            await command(host, c, chat, { kind: "retry", node: NodeId.make(at) })
          }),
      ).pipe(Command.withDescription("Ask a turn again: a sibling over the same line, on the settings as they stand")),
      Command.make(
        "settings",
        {
          id: chatId,
          set: Argument.String("key=value").pipe(
            Argument.withDescription(`${settingKeys}; =default takes one off`),
            Argument.variadic(),
          ),
        },
        ({ id, set }) =>
          hosted(async (host, c) => {
            const chat = StoryId.make(id)
            let v = await host.chats.get(chat)
            if (set.length) {
              await host.chats.patch(chat, { settings: patchOf(v.settings, set), expectedRevision: v.revision })
              v = await host.chats.get(chat)
            }
            out(
              c.json
                ? `${JSON.stringify({ settings: v.settings, inherited: v.inherited, revision: v.revision })}\n`
                : [
                    ...settingLines(v.settings),
                    `inherits\t${v.inherited.model ? `${v.inherited.model.provider}/${v.inherited.model.model}` : "no model"}${v.inherited.effort ? `, effort ${v.inherited.effort}` : ""}`,
                  ].join("\n") + "\n",
            )
          }),
      ).pipe(Command.withDescription("Show the chat's Run settings and what an unset one resolves to, or set some")),
      Command.make(
        "stop",
        { id: chatId, run: Flag.String("run").pipe(Flag.withDescription("only this run"), Flag.optional) },
        ({ id, run }) =>
          hosted(async (host, c) => {
            const r = await host.chats.stop(StoryId.make(id), Option.isSome(run) ? RunId.make(run.value) : undefined)
            out(c.json ? `${JSON.stringify(r)}\n` : `${r.stopped ?? "nothing ran"}\n`)
          }),
      ).pipe(Command.withDescription("Stop the chat's run")),
      Command.make(
        "answer",
        {
          id: chatId,
          run: Argument.String("run").pipe(Argument.withDescription("the run, as its ask frame names it")),
          ask: Argument.String("ask").pipe(Argument.withDescription("the question, as its ask frame names it")),
          approve: Argument.String("answer").pipe(
            Argument.filterMap(
              (s) => (s === "yes" || s === "no" ? Option.some(s) : Option.none()),
              () => "expected yes or no",
            ),
            Argument.withDescription("yes or no"),
          ),
        },
        ({ id, run, ask, approve }) =>
          hosted(async (host, c) => {
            const r = await host.chats.answer(StoryId.make(id), {
              runId: RunId.make(run),
              ask,
              approve: approve === "yes",
            })
            out(c.json ? `${JSON.stringify(r)}\n` : `${r.answered ? "answered" : "no such question open"}\n`)
          }),
      ).pipe(Command.withDescription("Answer a question a run of the chat asks")),
      Command.make("rename", { id: chatId, title: words("title", "the title; - clears it") }, ({ id, title }) =>
        hosted(async (host, c) => {
          const t = title.join(" ")
          const { chat } = await host.chats.patch(StoryId.make(id), { title: t === "-" ? null : t })
          out(c.json ? `${JSON.stringify(chat)}\n` : `${chat.title ?? ""}\n`)
        }),
      ).pipe(Command.withDescription("Name the chat")),
      Command.make(
        "star",
        {
          id: chatId,
          off: Flag.Boolean("off").pipe(Flag.withDefault(false), Flag.withDescription("take the star off")),
        },
        ({ id, off }) =>
          hosted(async (host, c) => {
            const { chat } = await host.chats.patch(StoryId.make(id), { starred: !off })
            out(c.json ? `${JSON.stringify(chat)}\n` : `${chat.starred ? "★" : "☆"}\n`)
          }),
      ).pipe(Command.withDescription("Star the chat (or --off)")),
      Command.make(
        "remove",
        { ids: Argument.Int("id").pipe(Argument.withDescription("chat ids"), Argument.variadic({ min: 1 })) },
        ({ ids }) =>
          hosted(async (host, c) => {
            const left = await host.chats.remove(ids.map((i) => StoryId.make(i)))
            const kept = ids.filter((i) => left.some((r) => r.id === i))
            if (kept.length)
              say(c.lang === "en" ? `busy, kept: ${kept.join(" ")}` : `仍在运行，保留：${kept.join(" ")}`)
            if (c.json) out(`${JSON.stringify(left)}\n`)
          }),
      ).pipe(Command.withDescription("Remove chats, their blobs with them (a busy one stays)")),
      Command.make(
        "export",
        {
          id: chatId,
          format: Flag.Literals("format", ["md", "json"]).pipe(
            Flag.withDescription("md (default) or json"),
            Flag.optional,
          ),
        },
        ({ id, format }) =>
          hosted(async (host, c) => {
            out(
              await host.chats.export(
                StoryId.make(id),
                c.json ? "json" : Option.getOrElse(format, () => "md" as const),
              ),
            )
          }),
      ).pipe(Command.withDescription("Export the chat: its line as Markdown, or the whole tree as JSON")),
    ]),
  )
}
