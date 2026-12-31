import { NodeId, RunId, StoryId, isResourceId } from "@effect-tavern/runtime/src/ids.ts"
import type { Schema } from "effect"
import { isComposerTheater, isTheaterEnabled } from "@effect-tavern/runtime/src/theater.ts"
import { getAtPointer, normalizePointer } from "@effect-tavern/runtime/src/state.ts"
import { decodeCommand, type WireCommand } from "@effect-tavern/runtime/src/session-command.ts"
import { InvalidRequest } from "./errors.ts"
import { terminalText } from "./term/screen.ts"
import type { CliEvent, CliHost } from "./cli-host.ts"
import type { World } from "./cli/config.ts"

type Output = Pick<World, "out" | "err" | "terminal">

const idOf = (text: string) => {
  if (!/^\d+$/.test(text)) throw new Error(`expected node id, got ${text}`)
  return NodeId.make(Number(text))
}
/** A state value as typed: JSON when it parses (`3`, `true`, `"a b"`, `["x"]`), the raw text otherwise. */
const jsonOf = (raw: string): Schema.Json => {
  try {
    return JSON.parse(raw) as Schema.Json
  } catch {
    return raw
  }
}
/** `path=value` as the patch op that sets it: `add` on an object member replaces it or creates it (RFC 6902). */
const setOp = (path: string, raw: string) => ({ op: "add" as const, path: normalizePointer(path), value: jsonOf(raw) })
const help =
  "/greet [index], /act text, /note text, /pin resource-id text, /set /path=value, /notes [key|json], /forget key, /dream [node], /swipe [node], /reword [note], /retry [node], /checkout node|root, /do {command json}, /tree, /context, /detail [node], /inspect [node], /attach, /stop [run], /quit"

/** A run's failure as the terminal words it: the story and phase, then the provider's or the host's own words. */
const failureOf = (story: StoryId, e: Extract<CliEvent, { kind: "error" }>) => {
  const context = `story ${story} · ${e.phase}`
  const message = [context, e.status && `HTTP ${e.status}`, e.body || e.message || e.code].filter(Boolean).join("\n")
  return Object.assign(new Error(terminalText(message)), { code: e.code, fault: { ...e, message } })
}

/** A command as the caller wrote it: text that is not JSON, or JSON that is none of the story's commands, is the
 *  caller's mistake and refused as such. */
const commandOf = (text: string): WireCommand => {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new InvalidRequest({ message: `the command is not JSON: ${(e as Error).message}` })
  }
  try {
    return decodeCommand(raw)
  } catch (e) {
    throw new InvalidRequest({ message: `not one of the story's commands: ${(e as Error).message}` })
  }
}

/** One command of the story's algebra as any caller sends it (`tavern story do`): the body of `POST /` and of a view's
 *  `tavern.perform` (session-command.ts `WireCommand`: a node left out is the head, an `expectedRevision` the story
 *  has moved past refused before anything runs). Its events as they come, JSONL with `jsonl`, else its prose and the
 *  story's head and revision after it. */
export const doCommand = async (host: CliHost, story: StoryId, text: string, jsonl: boolean, world: Output) => {
  const out = (s: string) => world.out.write(`${s}\n`)
  const command = commandOf(text)
  let error: Error | undefined
  await host.submit(story, command, (e) => {
    if (jsonl) out(JSON.stringify(e))
    else if (e.kind === "delta" && e.part.type === "text-delta") world.out.write(e.part.text)
    if (e.kind === "error") error = failureOf(story, e)
  })
  if (error) throw error
  if (!jsonl) {
    const t = await host.timeline(story)
    out(`\nhead ${t.head ?? "root"} · revision ${t.revision}`)
  }
}

export const play = async (
  host: CliHost,
  target: string,
  options: {
    input?: string
    jsonl: boolean
    card?: boolean
    // a new story's opening (the greet action): which greeting, `start` fields set, a note to the narrator
    greeting?: number
    set?: Record<string, string>
    note?: string
    user?: string
  },
  world: Output,
) => {
  const out = (s: string) => world.out.write(`${s}\n`)
  const note = (s: string) => world.err.write(`${s}\n`)
  const numeric = /^\d+$/.test(target) && !options.card
  const opens = options.greeting !== undefined || options.set !== undefined || options.note !== undefined
  if (numeric && opens) throw new Error("--greeting, --set and --note open a new story: pass a card")
  if (numeric && !(await host.list()).some((s) => s.id === Number(target))) throw new Error(`no story ${target}`)
  const story = numeric ? StoryId.make(Number(target)) : await host.create(target)
  if (options.user?.trim()) await host.wearName(story, options.user.trim())
  const [initialTimeline, view] = await Promise.all([host.timeline(story), host.card(story)])
  let head = initialTimeline.head
  // a terminal draws no view: where every composer theater is a view's own, the first is offered all the same
  const offered =
    view.layer.composerSlot ?? view.layer.theaters.find((t) => isTheaterEnabled(t) && isComposerTheater(t))?.id
  const emit = (event: CliEvent) => {
    if (event.kind === "change") head = event.head
    if (options.jsonl) out(JSON.stringify(event))
    else if (event.kind === "run" || (event.kind === "attach" && event.runId)) note(`[run ${event.runId}]`)
    else if (event.kind === "stage") note(`[${event.phase}]`)
    else if (event.kind === "delta" && event.part.type === "text-delta") world.out.write(event.part.text)
    else if (event.kind === "attach" && event.draft?.text) world.out.write(event.draft.text)
  }
  const failure = (e: Extract<CliEvent, { kind: "error" }>) => failureOf(story, e)
  const attach = async () => {
    let error: Error | undefined
    await host.attach(story, (e) => {
      emit(e)
      if (e.kind === "error") error = failure(e)
    })
    head = (await host.timeline(story)).head
    if (error) throw error
  }
  const send = async (action: WireCommand) => {
    let error: Error | undefined
    let streamed = false // a narrated opening already wrote its prose
    await host.submit(story, action, (e) => {
      emit(e)
      if (e.kind === "error") error = failure(e)
      if (e.kind === "delta") streamed = true
    })
    if (!options.jsonl) {
      world.out.write("\n")
      if (head !== null) {
        const [detail, timeline] = await Promise.all([
          host.detail(story, head),
          action.kind === "greet" && !streamed ? host.timeline(story) : undefined,
        ])
        for (const p of detail.patches)
          out(
            `${p.path}: ${JSON.stringify(getAtPointer(detail.beforeState, p.path)) ?? "—"} → ${JSON.stringify(getAtPointer(detail.afterState, p.path)) ?? "—"}`,
          )
        const next = offered && detail.theaters[offered]
        if (next !== undefined) out(JSON.stringify(next))
        if (timeline) out(timeline.nodes.find((n) => n.id === head)?.prose ?? "")
      }
    }
    if (error) throw error
  }
  const node = (value?: string) => {
    if (value) return idOf(value)
    if (head === null) throw new Error("story has no head")
    return head
  }
  const show = (kind: string, value: unknown) =>
    out(JSON.stringify(options.jsonl ? { kind, value } : value, null, options.jsonl ? undefined : 2))
  const line = async (text: string) => {
    if (!text.trim()) return
    if (!text.startsWith("/")) return send({ kind: "advance", input: { text } })
    const [command, ...parts] = text.split(" ")
    const rest = parts.join(" ").trim()
    switch (command) {
      case "/help":
        note(help)
        return
      case "/greet":
        return send({ kind: "greet", greeting: rest ? idOf(rest) : 0 })
      case "/act":
        return send({ kind: "advance", input: { text: rest } })
      case "/note":
        return send({ kind: "advance", input: { text: "", note: rest } })
      case "/pin": {
        const start = rest.search(/\s/u)
        const id = start < 0 ? rest : rest.slice(0, start)
        if (!isResourceId(id)) throw new Error("expected a resource ID after /pin")
        return send({ kind: "advance", input: { text: start < 0 ? "" : rest.slice(start).trimStart(), invoke: [id] } })
      }
      case "/set": {
        const split = rest.indexOf("=")
        if (split < 1) throw new Error("use /set /path=value (values may be JSON)")
        return send({ kind: "setField", node: node(), patches: [setOp(rest.slice(0, split), rest.slice(split + 1))] })
      }
      case "/notes": {
        if (!rest) return show("notes", (await host.detail(story, node())).notes)
        if (!rest.startsWith("{")) return show("note", await host.note(story, node(), rest))
        const { key, summary, body } = JSON.parse(rest)
        return send({ kind: "setNote", node: node(), key, summary, body })
      }
      case "/forget":
        return send({ kind: "forgetNote", node: node(), key: rest })
      case "/dream": {
        // the dream command runs beside the turns, and its stream is the dream's to its end, a failure its last event
        const at = node(rest)
        let error: Error | undefined
        await host.submit(story, { kind: "dream", node: at }, (e) => {
          emit(e)
          if (e.kind === "error") error = failure(e)
        })
        if (error) throw error
        return show("notes", (await host.detail(story, at)).notes)
      }
      case "/swipe":
        return send({ kind: "swipe", node: node(rest) })
      case "/reword":
        return send({ kind: "reword", node: node(), note: rest || undefined })
      case "/retry":
        return send({ kind: "runStage", node: node(rest), stage: "narrate" })
      case "/checkout":
        return send({ kind: "checkout", node: rest === "root" ? null : idOf(rest) })
      case "/do":
        return send(commandOf(rest))
      case "/tree":
        show("tree", await host.timeline(story))
        return
      case "/context":
        show("context", await host.context(story, head))
        return
      case "/detail":
        show("detail", await host.detail(story, node(rest)))
        return
      case "/inspect":
        show("inspect", await host.trace(story, node(rest)))
        return
      case "/attach":
        return attach()
      case "/stop":
        show("stop", await host.stop(story, rest ? RunId.make(rest) : undefined))
        return
      default:
        throw new Error(`unknown command ${command}; /help lists commands`)
    }
  }
  note(`story ${story}`)
  if (options.jsonl) out(JSON.stringify({ kind: "story", id: story }))
  // a person's stop: the run named, or whatever runs now
  const stop = (runId?: RunId) => {
    void host.stop(story, runId).catch((e) => note(String(e)))
  }
  const interrupt = () => stop()
  process.on("SIGINT", interrupt)
  try {
    await attach()
    if (opens)
      await send({
        kind: "greet",
        ...(options.greeting !== undefined && { greeting: options.greeting }),
        ...(options.set && { patches: Object.entries(options.set).map(([path, v]) => setOp(path, v)) }),
        ...(options.note !== undefined && { note: options.note }),
      })
    if (options.input !== undefined) {
      await line(options.input)
      await host.drain?.(30_000)
      return
    }
    const interactive = world.terminal?.in === true
    const terminal = interactive && !options.jsonl
    // Serialize regular lines; stop bypasses the queue so it can interrupt the active turn.
    let pending = Promise.resolve()
    if (terminal) {
      note(help)
      world.err.write("> ")
    }
    for await (const raw of console) {
      const text = raw.replace(/\r$/, "")
      if (text === "/quit") break
      if (!interactive) {
        await line(text)
        continue
      }
      const stopping = /^\/stop(?:\s+(\S+))?\s*$/.exec(text)
      if (stopping) {
        stop(stopping[1] ? RunId.make(stopping[1]) : undefined)
        continue
      }
      pending = pending.then(async () => {
        try {
          await line(text)
        } catch (e) {
          note(String(e))
          process.exitCode = 1
        }
        if (terminal) world.err.write("> ")
      })
    }
    await pending
    await host.drain?.(30_000)
  } finally {
    process.off("SIGINT", interrupt)
  }
}
