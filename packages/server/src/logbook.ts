import type { NodeId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// The logbook observes one story action from start to exit and forwards its events and exit unchanged.
// Each turn that made a model call gets one JSONL entry. A failed or interrupted action is also recorded,
// except for a Rejected action that made no call. Successful housekeeping actions leave the log quiet.
// It writes no story data: the session's store files the Inspector calls with the nodes they belong to (session.ts
// `Filed`). The turn record holds usage and the complete failed attempts.
//
// A standalone server starts printing at host(). A turn is named by its card and story titles (lines.ts `titled`),
// read when it starts; the file keeps the story's id. Full mode shows each request before fetch and its reply as
// content (body.ts reads chat and decision requests: every text word for word, the envelope folded into one row of facts;
// a body it cannot read, or one that fails to lay out, is printed exactly as it came). A failed call shows the upstream
// error and, in full mode, the request as it was sent, byte for byte (copied off the terminal it is what the gateway
// received): a fault in a parameter is only seen there. Every summary names the stages that ran. Every level shows upstream errors, including failed
// attempts in a turn that later recovers. Turn mode adds the final summary; quiet shows it for failed turns. Compact
// modes give the path to the full failed request.
// An owned TTY with colour can redraw one live row (screen.ts `screenOn`: no escapes without colour). Redirected output has dated summaries and a one-minute wait notice
// in full and turn modes. A guest on Vite's terminal writes permanent lines immediately, without the banner.
import type { ChatEvent } from "@effect-tavern/runtime/src/chat-session.ts"
import type { Event, Events } from "@effect-tavern/runtime/src/session.ts"
import type { ObservedAction } from "@effect-tavern/runtime/src/story-turn.ts"
import type { AuditEntry } from "@effect-tavern/runtime/src/catalog/authorize.ts"
import { Cause, Effect, Exit, Stream } from "effect"
import { join } from "node:path"
import { homedir } from "node:os"
import { readRequest } from "./logbook/body.ts"
import {
  secs,
  finished,
  liveRow,
  sum,
  waitLine,
  banner,
  callHead,
  envelope,
  raw,
  spoken,
  questionRows,
  type Phase,
  type Call,
  type Entry,
  type Title,
} from "./logbook/lines.ts"
import { turnsFile } from "./logbook/file.ts"
import { words, type Doing } from "./logbook/words.ts"
import type { StageMap } from "@effect-tavern/runtime/src/stage-state.ts"
/** The action as a turn's line names it: a theater product asked for on a node is "theater". */
const doing = (a: ObservedAction | { kind: "chat" }): Doing =>
  a.kind === "runStage" && a.stage === "theater" ? "theater" : a.kind
import { terminalText } from "./term/screen.ts"
import {
  block,
  cells,
  explain,
  factsOf,
  stderrScreen,
  troubleOf,
  type Facts,
  type Lang,
  type Screen,
  type Trouble,
} from "./term/index.ts"

const isRejected = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { _tag?: unknown })._tag === "tavern/Rejected"

export type Level = "full" | "turn" | "quiet"
export const levels: readonly Level[] = ["full", "turn", "quiet"]

export interface Logbook {
  defect: (detail: string) => void
  /** A node was saved without its calls (sqlite-stories.ts `store`): one line, the story goes on. */
  traceLost: (cause: unknown) => void
  /** The server is up (the banner; from here on the logbook speaks), or it could not start (the failure's block). */
  host(fact: { url: string; data: string; version: string; model?: string } | { failed: unknown }): void
  /** One story's turns: wraps a turn's event stream, unchanged, observed from start to exit. `title` is read as each
   *  turn starts, so a renamed story or card is named anew. */
  turn(story: StoryId, title: () => Title): (action: ObservedAction, events: Events) => Events
  chat<E>(id: () => StoryId | undefined, events: Stream.Stream<ChatEvent, E>): Stream.Stream<ChatEvent, E>
  /** One catalog call a free chat's model made (runtime catalog/authorize.ts `AuditEntry`): a line of its facts in full
   *  mode, any refusal in turn mode too. Nothing of its input or output. */
  audit(chat: StoryId, entry: AuditEntry): void
  /** Resolves once all queued turn records have been written to disk. */
  flush(): Promise<void>
}

/** A step that must never reach the turn: whatever it throws stays here. */
const safe = (f: () => void) => {
  try {
    f()
  } catch {
    // the logbook's own trouble is never the turn's
  }
}
const tilde = (path: string) => {
  const home = homedir()
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path
}

interface Run {
  story: StoryId
  title: Title
  action: Doing
  at: number
  phase?: Phase
  stageAt: number
  written: number
  waited: boolean
}

interface FailedAttempt {
  phase: Phase
  model: string
  attempt: number
  url: string
  requestBody?: string
  status?: number
  ms: number
  requestId?: string
  body?: string
  error: string
}

/** A summary points to the failed exchange that owns its raw body. A failure without a matching
 * exchange (including an internal fault after a recovered attempt) keeps its own facts. */
const filedFault = (fault: Facts, phase: Phase | undefined, attempts: readonly FailedAttempt[]) => {
  if (fault.code === "upstream") {
    const match = attempts.findLast(
      (a) =>
        a.phase === phase &&
        a.status === fault.status &&
        a.error === (fault.body ?? fault.message) &&
        (!fault.model || a.model === fault.model) &&
        (!fault.requestId || a.requestId === fault.requestId),
    )
    if (match) return { code: fault.code, status: fault.status, attempt: match.attempt }
  }
  return fault
}

/** The host a call went to (its path, the format's, says nothing a person checks; the file keeps the whole URL). */
const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** A request as content (body.ts, lines.ts `spoken` and `envelope`); a body no reading knows, or any trouble reading
 *  or laying it out, prints it exactly as it came: the log never loses a request. */
const content = (body: string, n: number, p: Parameters<typeof spoken>[2], tools = false): string[] => {
  try {
    const read = readRequest(body, { tools })
    if (read) return [...spoken(read.said, n, p), ...questionRows(read.questions ?? [], n, p), ...envelope(read, n, p)]
  } catch {
    // shown as it came, below
  }
  return ["", terminalText(body)]
}

export const openLogbook = (
  o: {
    /** `<data>/log`; absent: no file. */
    dir?: string
    /** TAVERN_LOG / tavern start --log; default "full". */
    level?: Level
    /** Someone else owns the terminal (Vite's dev server): finished lines only. */
    guest?: boolean
    screen?: Screen
    lang?: Lang
    /** Epoch ms; a test's own. */
    clock?: () => number
  } = {},
): Logbook => {
  const guest = o.guest ?? false
  const screen = o.screen ?? stderrScreen({ live: !guest })
  const level = o.level ?? "full"
  const lang = o.lang ?? "zh"
  const clock = o.clock ?? Date.now
  const w = words[lang]
  const live = screen.live && !guest && level !== "quiet"
  const paint = () => ({ lang, color: screen.color, full: !screen.live && !guest })
  let speaking = guest
  const held: string[] = [] // what was said before the host came up: the file's trouble
  const running: Run[] = []
  let drawn = false
  let painted = 0

  const write = (s: string) => safe(() => screen.write(s))
  const clear = () => {
    if (drawn) write("\r\x1b[K")
    drawn = false
  }
  const draw = () => {
    const r = running.at(-1)
    if (!live || !speaking || !r) return clear()
    const now = clock()
    painted = now
    write(
      `\r\x1b[K${liveRow({ story: r.story, title: r.title, action: r.action, ...(r.phase && { phase: r.phase }), stageMs: now - r.stageAt, ms: now - r.at, written: r.written }, cells(screen), lang)}`,
    )
    drawn = true
  }
  /** Permanent lines above the live row, which is drawn again under them. */
  const say = (lines: readonly string[], always = false) => {
    if (!speaking && !always) return
    clear()
    if (lines.length) write(`${lines.join("\n")}\n`)
    draw()
  }
  /** A failure: its head lines (the caller's), then the step-1 block, which stays. */
  const sayBlock = (head: readonly string[], trouble: () => Trouble, always = false) => {
    if (!speaking && !always) return
    clear()
    safe(() => {
      const t = trouble()
      if (head.length) write(`${head.join("\n")}\n`)
      block(screen, "", t)
    })
    draw()
  }

  // one timer while anything runs: the live row's tenths, or (no live row) the minute a call has waited
  let timer: ReturnType<typeof setInterval> | undefined
  const tick = () =>
    safe(() => {
      if (live) return draw()
      if (guest || level === "quiet") return
      const now = clock()
      for (const r of running)
        if (r.phase && !r.waited && now - r.stageAt >= 60_000) {
          r.waited = true
          say([waitLine(now, r.title, r.story, r.action, r.phase, now - r.stageAt, paint(), cells(screen))])
        }
    })
  const timing = () => {
    if (running.length && !timer && (live || (!guest && level !== "quiet"))) {
      timer = setInterval(tick, live ? 100 : 1000)
      timer.unref?.()
    }
    if (!running.length && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const file =
    o.dir === undefined
      ? undefined
      : turnsFile(o.dir, (e) => {
          const code = (e as { code?: unknown } | null)?.code
          const line = w.host.fileBroken(
            tilde(o.dir!),
            typeof code === "string" ? code : String((e as Error)?.message ?? e),
          )
          if (speaking) say([line])
          else held.push(line)
        })

  const record = o.dir && join(o.dir, "turns.jsonl")
  const keep = (
    e: Entry,
    failedAttempts: readonly FailedAttempt[],
    callFaults: Map<Call, ReturnType<typeof filedFault>>,
  ) => {
    const fault = e.fault && filedFault(e.fault, e.phase, failedAttempts)
    safe(() =>
      file?.add({
        at: new Date(e.at).toISOString(),
        story: e.story,
        action: e.action,
        end: e.end,
        ms: e.ms,
        ...(e.node !== undefined && { node: e.node }),
        ...(e.phase && { phase: e.phase }),
        usage: sum(e.calls),
        calls: e.calls.map((c) => ({
          phase: c.phase,
          ...(c.product && { product: c.product }),
          ...(c.via && { via: c.via }),
          ...(c.model && { model: c.model }),
          ms: c.ms,
          usage: c.usage,
          ...(c.fault && { fault: callFaults.get(c) }),
        })),
        ...(fault && { fault }),
        ...(failedAttempts.length && { failedAttempts }),
      }),
    )
    // a stage that failed after its node landed fails no stream: its own call's fault says what happened and what next
    const failedStage = !fault && Object.values(e.stages ?? {}).some((s) => s?.status === "failed")
    const stageCall = failedStage ? e.calls.findLast((c) => c.fault && !c.via) : undefined
    const shown = fault ?? (stageCall && callFaults.get(stageCall))
    if (shown && !("attempt" in shown)) {
      sayBlock([], () => troubleOf(shown, lang))
      if (record && level !== "full") say([record])
    }
    if (level !== "quiet" || e.end === "failed")
      say([...(level === "full" ? [""] : []), ...finished(e, cells(screen), paint())])
  }

  const observe = (story: StoryId, titleOf: () => Title, action: ObservedAction | { kind: "chat" }) => {
    let title: Title = { card: "?" }
    safe(() => {
      const t = titleOf()
      title = { card: terminalText(t.card), ...(t.story && { story: terminalText(t.story) }) }
    })
    const run: Run = {
      story,
      title,
      action: doing(action),
      at: clock(),
      stageAt: clock(),
      written: 0,
      waited: false,
    }
    const calls: Call[] = []
    const callFaults = new Map<Call, ReturnType<typeof filedFault>>()
    const requests = new Map<number, { url: string; requestBody?: string }>()
    const failedAttempts: FailedAttempt[] = []
    const sent: Partial<Record<Phase, number>> = {}
    const decisionRequests: Partial<Record<Phase, number>> = {}
    const exchange = ({
      phase,
      model,
      attempt,
      exchange: x,
      via,
    }: Omit<Extract<Event, { kind: "exchange" }>, "phase"> & { phase: Phase }) => {
      const p = paint()
      const n = cells(screen)
      const head = (arrow: "→" | "←", facts: string[], status?: string, failed?: boolean) =>
        callHead({ arrow, title, story, stage: phase, attempt, facts, failed, status }, n, p)
      if (x.kind === "request") {
        requests.set(attempt, { url: x.url, ...(x.body !== undefined && { requestBody: x.body }) })
        sent[phase] = (sent[phase] ?? 0) + 1
        if (via === "decision") decisionRequests[phase] = (decisionRequests[phase] ?? 0) + 1
        if (level === "full") {
          // narrate's one tool is its delivery tool: its description is what the model reads (all of it under wrap)
          const body = x.body === undefined ? [] : content(x.body, n, p, phase === "narrate")
          say(["", ...head("→", [model, hostOf(x.url)]), ...body])
        }
        return
      }
      const request = requests.get(attempt)
      requests.delete(attempt)
      const status = x.status === undefined ? w.noResponse : `HTTP ${x.status}`
      const failed = x.error !== undefined
      const facts = [secs(x.ms), ...(x.requestId ? [x.requestId] : [])]
      if (x.error !== undefined && request) {
        const { kind: _, ...response } = x
        failedAttempts.push({ phase, model, attempt, ...request, ...response, error: x.error })
      }
      if (level === "full")
        say([
          "",
          ...head("←", facts, status, failed),
          ...(x.body ? spoken([{ who: "assistant", texts: [x.body] }], n, p) : []),
          ...(x.error !== undefined ? ["", terminalText(x.error)] : []),
          ...(x.error !== undefined && request?.requestBody !== undefined ? raw(w.json, request.requestBody, p) : []),
        ])
      else if (x.error !== undefined)
        say([...head("←", facts, status, true), terminalText(x.error), ...(record ? [record] : [])])
    }
    let node: NodeId | undefined
    let stopped = false
    let stages: StageMap | undefined
    let failedAt: Phase | undefined
    safe(() => {
      running.push(run)
      timing()
    })
    const see = (e: Event | ChatEvent) => {
      if (e.kind === "exchange") exchange("phase" in e ? e : { ...e, phase: "chat" })
      else if (e.kind === "stage") {
        run.phase = e.phase
        run.stageAt = clock()
        run.waited = false
        safe(draw)
      } else if (e.kind === "step") {
        run.phase = "chat"
        run.stageAt = clock()
        run.waited = false
      } else if (e.kind === "text") {
        run.written += e.text.length
        if (clock() - painted >= 100) safe(draw)
      } else if (e.kind === "delta") {
        if (e.part.type === "text-delta") run.written += e.part.text.length
        if (clock() - painted >= 100) safe(draw)
      } else if (e.kind === "call") {
        if (e.fault) callFaults.set(e, filedFault(e.fault, e.phase, failedAttempts))
        calls.push(e)
        if (e.fault && (!("via" in e) || !e.via)) failedAt = e.phase
      } else if (e.kind === "change" && e.node) {
        node = e.node.id
        if (!("turn" in e.node)) {
          stopped = e.node.status === "stopped"
          return
        }
        stopped = e.node.turn.proseStatus === "stopped"
        stages = e.node.turn.stages
      }
    }
    const done = (exit: Exit.Exit<unknown, unknown>) => {
      const i = running.indexOf(run)
      if (i >= 0) running.splice(i, 1)
      timing()
      // the entry's node: the last one the stream reported, or the one a stage action is about
      const named =
        action.kind === "runStage" || action.kind === "skipStage" || action.kind === "motifs" || action.kind === "dream"
          ? action.node
          : undefined
      const at = node ?? named
      const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      const failed = Exit.isFailure(exit) && !interrupted
      const entry: Entry = {
        story,
        title,
        action: doing(action),
        at: run.at,
        ms: clock() - run.at,
        end: failed
          ? "failed"
          : interrupted
            ? node === undefined
              ? "withdrawn"
              : "stopped"
            : stopped
              ? "stopped"
              : "landed",
        ...(at !== undefined && { node: at }),
        calls,
        requests: sent,
        decisionRequests,
        ...(failed && {
          ...((failedAt ?? run.phase) && { phase: failedAt ?? run.phase }),
          fault: factsOf(exit.cause),
        }),
        ...(stages && { stages }),
      }
      // a refused action (session.ts `Rejected`) that called no model is the request's answer, not a turn to report
      const refused = failed && !calls.length && isRejected(Cause.squash(exit.cause))
      if (!refused && (calls.length || entry.end !== "landed")) keep(entry, failedAttempts, callFaults)
      else safe(draw)
    }

    return { see, done }
  }
  // A first send receives its id with the pending node. Observe upstream events once at the gate,
  // independent of readers attaching or leaving, and skip a withdrawn open that never wrote a row.
  const observing = <A extends Event | ChatEvent, E>(
    events: Stream.Stream<A, E>,
    start: () => ReturnType<typeof observe> | undefined,
  ) =>
    Stream.suspend(() => {
      let observer = start()
      return events.pipe(
        Stream.tap((e) => Effect.sync(() => safe(() => (observer ??= start())?.see(e)))),
        Stream.onExit((exit) => Effect.sync(() => safe(() => observer?.done(exit)))),
      )
    })
  return {
    defect: (detail) => safe(() => say(detail.split("\n").map((line) => terminalText(line)))),
    audit: (chat, e) =>
      safe(() => {
        if (level === "quiet" || (level === "turn" && e.verdict === "allow" && e.status === "completed")) return
        const asked = e.approved === undefined ? "" : e.approved ? " ✓" : " ✗"
        say([
          `#${chat} ${terminalText(e.op)} ${e.verdict}${asked} ${e.status}${e.code ? ` ${terminalText(e.code)}` : ""} ${secs(e.ms)}`,
        ])
      }),
    traceLost: (cause) =>
      safe(() => {
        const why = terminalText(String((cause as Error | null)?.message ?? cause).split("\n")[0] ?? "")
        const line = w.host.traceBroken(why)
        if (speaking) say([line])
        else held.push(line)
      }),
    host: (fact) =>
      safe(() => {
        if ("failed" in fact) return sayBlock([w.host.didNotStart], () => explain(fact.failed, lang), true)
        speaking = true
        if (!guest) {
          const t = troubleOf({ code: "no-model", message: "", agent: "builtin:narrator", work: "narrate" }, lang)
          say(banner({ ...fact, data: tilde(fact.data) }, t, cells(screen), lang).concat(""))
        }
        say(held.splice(0))
      }),
    turn: (story, titleOf) => (action, events) => observing(events, () => observe(story, titleOf, action)),
    chat: (id, events) =>
      observing(events, () => {
        const story = id()
        return story === undefined
          ? undefined
          : observe(story, () => ({ card: lang === "zh" ? "自由对话" : "Chat" }), { kind: "chat" })
      }),
    flush: () => file?.flush() ?? Promise.resolve(),
  }
}
