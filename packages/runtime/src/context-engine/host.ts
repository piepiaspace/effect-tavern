// Main-thread async `host.{lore, history, notes, decide}` bridge + sync `Start.snapshot` assembly and `run_code` StageTool.
import type { BoundDecision, Question } from "@effect-tavern/provider/src/decide.ts"
import { type StageTool, stageTool } from "@effect-tavern/provider/src/stage-tool.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { Effect, JsonPatch, Schema, Semaphore } from "effect"
import type { contextLookup } from "../context.ts"
import { NodeId } from "../ids.ts"
import { isTurnInput, textOf as proseOf, type Turn } from "../journal.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import {
  SandboxError,
  type CallTrace,
  type HostTools,
  type RunCodeModeEffect,
  type SandboxSnapshot,
} from "../sandbox/index.ts"
import type { Json } from "../sandbox/policy.ts"
import { newsState, type CompiledState } from "../state.ts"
import { historyOf } from "../history.ts"
import { projectModelTranscript } from "../projection.ts"
import { foldIn } from "../derived.ts"
import { foldTurn } from "../turn-fold.ts"
import { packRecentTurns, type StoryContextPort } from "./evidence.ts"
import { notesHost } from "./notes-host.ts"
import type { Notes } from "./notes.ts"
import { isRecord, type DecideUsageAccumulator } from "./shared.ts"

const MAX_DECIDE_CONCURRENCY = 4

const asJson = (value: unknown): Json => value as Json

const validateQuestions = (raw: unknown): Record<string, Question> => {
  if (!isRecord(raw)) throw new TypeError("host.decide(questions): questions must be a non-empty object")
  const keys = Object.keys(raw)
  if (!keys.length) throw new TypeError("host.decide(questions): questions must contain at least one entry")
  const out: Record<string, Question> = {}
  for (const k of keys) {
    const q = raw[k]
    if (!isRecord(q) || typeof q["instructions"] !== "string" || !q["instructions"].trim())
      throw new TypeError(`host.decide: question '${k}' requires non-empty string instructions`)
    const t = q["type"]
    if (t === "boolean") {
      const crit = isRecord(q["criteria"])
        ? {
            ...(typeof q["criteria"]["true"] === "string" && { true: q["criteria"]["true"] }),
            ...(typeof q["criteria"]["false"] === "string" && { false: q["criteria"]["false"] }),
          }
        : undefined
      out[k] = { type: "boolean", instructions: q["instructions"], ...(crit && { criteria: crit }) }
    } else if (t === "choice") {
      if (isRecord(q["criteria"]) && Object.keys(q["criteria"]).length >= 2) {
        const criteria: Record<string, string | null> = {}
        for (const [ck, cv] of Object.entries(q["criteria"])) {
          if (cv !== null && typeof cv !== "string")
            throw new TypeError(`host.decide: choice '${k}' criteria '${ck}' must be string or null`)
          criteria[ck] = cv
        }
        out[k] = { type: "choice", instructions: q["instructions"], criteria }
      } else if (
        Array.isArray(q["options"]) &&
        q["options"].length >= 2 &&
        q["options"].every((x) => typeof x === "string")
      ) {
        out[k] = {
          type: "choice",
          instructions: q["instructions"],
          criteria: Object.fromEntries(q["options"].map((o) => [o, null])),
        }
      } else {
        throw new TypeError(`host.decide: choice question '${k}' requires criteria map (>=2 entries) or options array`)
      }
    } else if (t === "score") {
      if (
        !Array.isArray(q["criteria"]) ||
        q["criteria"].length < 2 ||
        !q["criteria"].every((x) => typeof x === "string")
      )
        throw new TypeError(`host.decide: score question '${k}' requires criteria array of >=2 strings`)
      out[k] = {
        type: "score",
        instructions: q["instructions"],
        criteria: q["criteria"] as [string, string, ...string[]],
      }
    } else {
      throw new TypeError(
        `host.decide: question '${k}' has unsupported type '${String(t)}' (expected boolean | choice | score)`,
      )
    }
  }
  return out
}

export interface OffstageHostOptions {
  /** Explicit branch anchor node (pre-turn = parent, post-turn/sleep = current node). Never story.head. */
  readonly anchorNodeId: NodeId | null
  /** Branch path from root to anchorNodeId (inclusive). */
  readonly anchorPath: readonly Turn[]
  readonly evidence: StoryContextPort
  /** The notes in force at the anchor. */
  readonly notes: Notes
  readonly state: Schema.Json
  /** The state's shape: its initial value (before visibility projection) starts the replay behind `host.state.diff` and
   *  `newsState`, and each turn settles under it as every reader's does (derived.ts `foldIn`). */
  readonly compiled?: CompiledState
  /** Optional visibility projector applied to replayed snapshots before `host.state.diff` and `newsState` comparison. */
  readonly projectState?: (state: Schema.Json) => Schema.Json
  readonly derived: Readonly<Record<string, unknown>>
  readonly lookup?: ReturnType<typeof contextLookup>
  readonly decision?: BoundDecision
  readonly decideUsage?: DecideUsageAccumulator
  /** Filled with the keys of the notes `host.notes.read` gave back whole. */
  readonly readNotes?: Set<string>
}

export interface OffstageHost {
  readonly tools: HostTools
  readonly snapshot: SandboxSnapshot
}

/** Assemble sync `Start.snapshot` (`host.state.*`) and main-thread async RPC bridges (`host.{lore, history, notes, decide}`). */
export const createOffstageHost = (opts: OffstageHostOptions): OffstageHost => {
  const {
    anchorNodeId,
    anchorPath,
    evidence,
    notes,
    state,
    compiled,
    projectState,
    derived,
    lookup,
    decision,
    decideUsage,
    readNotes,
  } = opts
  const semaphore = Semaphore.makeUnsafe(MAX_DECIDE_CONCURRENCY)
  const project = projectState ?? ((s: Schema.Json) => s)
  const initialState = compiled?.initial
  const fold = compiled ? foldIn(compiled) : foldTurn

  const stateAtTurnIndex = (upToIndex: number): Schema.Json => {
    let cur: Schema.Json = initialState ?? {}
    for (let i = 0; i <= upToIndex && i < anchorPath.length; i++) {
      cur = fold(cur, anchorPath[i]).state
    }
    return project(cur)
  }

  const diffState = (rawSince?: unknown): Json => {
    if (rawSince === null) {
      return asJson(JsonPatch.get(project(initialState ?? {}), state))
    }
    if (rawSince === undefined) {
      if (!anchorPath.length) return asJson([])
      const prev = anchorPath.length > 1 ? stateAtTurnIndex(anchorPath.length - 2) : project(initialState ?? {})
      return asJson(JsonPatch.get(prev, state))
    }
    if (typeof rawSince !== "number" || !Number.isInteger(rawSince)) {
      throw new TypeError("host.state.diff(sinceNodeId?): sinceNodeId must be an integer node id, null, or omitted")
    }
    const idx = anchorPath.findIndex((t) => t.id === rawSince)
    if (idx < 0) {
      throw new RangeError(`host.state.diff: node #${rawSince} is not on this branch`)
    }
    return asJson(JsonPatch.get(stateAtTurnIndex(idx), state))
  }

  /** The last entries of the model transcript, as the narrator reads them: a narrated turn each, and the steps with no
   *  prose between two of them as one entry of what they told (its node the last it covers). A run of mechanism steps
   *  never pushes the dialogue out, and the line of a turn that never came to pass is not read. */
  const recentTurns = (rawCount?: unknown) => {
    const requested = typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.floor(rawCount) : 5
    const limit = Math.max(1, Math.min(10, requested))
    const turnOf = new Map<NodeId, { node: Turn; turn: number }>()
    let turn = 0
    for (const node of anchorPath) turnOf.set(node.id, { node, turn: isTurnInput(node.input) ? ++turn : turn })
    return packRecentTurns(
      projectModelTranscript(anchorPath)
        .slice(-limit)
        .map((e) => {
          if (e.kind === "interlude")
            return { nodeId: e.toNode, turn: turnOf.get(e.toNode)!.turn, input: "", told: [...e.lines], prose: "" }
          const { node, turn } = turnOf.get(e.nodeId)!
          const { input, note } = historyOf(node)
          return {
            nodeId: e.nodeId,
            turn,
            input,
            ...(note !== undefined && { note }),
            ...(e.lines.length && { told: [...e.lines] }),
            prose: proseOf(e.assistant),
          }
        }),
    )
  }

  const snapshot: SandboxSnapshot = {
    state: asJson(state),
    ...(initialState !== undefined && { newsState: asJson(newsState(project(initialState), state)) }),
    derived: asJson(derived) as Readonly<Record<string, Json>>,
  }

  const tools: HostTools = {
    "state.diff": ([rawSince]) => diffState(rawSince),
    "lore.catalog": () => asJson(lookup ? lookup.units() : []),
    "lore.search": ([query, rawLimit]) => {
      if (typeof query !== "string") throw new TypeError("host.lore.search(query, limit?): query must be a string")
      if (!lookup) return []
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.max(1, Math.min(16, Math.floor(rawLimit))) : 8
      return asJson(lookup.search(query, "all", limit))
    },
    "lore.read": ([rawIds]) => {
      if (!Array.isArray(rawIds) || !rawIds.every((x) => typeof x === "string"))
        throw new TypeError("host.lore.read(ids): ids must be an array of resourceId strings")
      if (!lookup) throw new Error("lore is not available in this stage")
      // Strictly read-only peek: zero delivery/disclosure side effects.
      const res = lookup.peek(rawIds)
      if (!res.ok) throw new Error(res.message)
      return asJson(res.value)
    },

    "history.recent": ([rawTurns]) => asJson(recentTurns(rawTurns)),
    "history.search": ([query, rawOpts]) => {
      if (typeof query !== "string") throw new TypeError("host.history.search(query, opts?): query must be a string")
      const optsObj = typeof rawOpts === "number" ? { limit: rawOpts } : isRecord(rawOpts) ? rawOpts : {}
      return asJson(
        evidence.searchHistory({
          anchorNodeId,
          query,
          limit: typeof optsObj["limit"] === "number" ? optsObj["limit"] : undefined,
          cursor: typeof optsObj["cursor"] === "string" ? optsObj["cursor"] : undefined,
          maxBytes: typeof optsObj["maxBytes"] === "number" ? optsObj["maxBytes"] : undefined,
        }),
      )
    },
    "history.window": ([rawAround, rawOpts]) => {
      if (typeof rawAround !== "number" || !Number.isInteger(rawAround) || rawAround < 0)
        throw new TypeError("host.history.window(aroundNodeId, opts?): aroundNodeId must be a non-negative integer")
      const optsObj = isRecord(rawOpts) ? rawOpts : {}
      return asJson(
        evidence.readHistoryWindow({
          anchorNodeId,
          aroundNodeId: NodeId.make(rawAround),
          before: typeof optsObj["before"] === "number" ? optsObj["before"] : undefined,
          after: typeof optsObj["after"] === "number" ? optsObj["after"] : undefined,
          maxBytes: typeof optsObj["maxBytes"] === "number" ? optsObj["maxBytes"] : undefined,
        }),
      )
    },

    ...notesHost(notes, evidence, readNotes),

    decide: {
      quota: "decision",
      run: async ([rawQuestions, rawContext], abortSignal) => {
        const questions = validateQuestions(rawQuestions)
        if (!decision) return null
        const contextStr = isRecord(rawContext)
          ? Object.entries(rawContext)
              .map(([k, v]) => `<${k}>\n${typeof v === "string" ? v : JSON.stringify(v)}\n</${k}>`)
              .join("\n\n")
          : typeof rawContext === "string"
            ? rawContext
            : ""
        // Native Effect Semaphore + AbortSignal propagation: cancellation immediately drops queued permits and aborts HTTP.
        const effect = semaphore.withPermits(1)(
          Effect.gen(function* () {
            const result = yield* decision.decide(contextStr, questions, { maxRetries: 0 })
            if (decideUsage) {
              decideUsage.input += result.usage.input
              decideUsage.output += result.usage.output
              decideUsage.cacheRead += result.usage.cacheRead
              decideUsage.cacheWrite += result.usage.cacheWrite
              decideUsage.reasoning += result.usage.reasoning ?? 0
              decideUsage.calls += 1
            }
            return asJson(result.answers)
          }),
        )
        return Effect.runPromise(effect, { signal: abortSignal })
      },
    },
  }

  return { tools, snapshot }
}

export interface SandboxStepMeta {
  readonly probe?: true
  readonly calls: readonly CallTrace[]
  readonly console: readonly string[]
  readonly decideUsage?: Usage
}

export type RunCodeOutcome<T> =
  | { readonly kind: "inspect"; readonly value: unknown; readonly hint?: string }
  | { readonly kind: "commit"; readonly value: T }

export const isRunCodeCommit = (v: unknown): v is { readonly kind: "commit"; readonly value: unknown } =>
  isRecord(v) && v["kind"] === "commit"

/** Unwrap an optional `{ kind: "inspect", value }` envelope returned by habit in probe-only `run_code`. */
const unwrapInspect = (v: unknown): unknown =>
  isRecord(v) &&
  v["kind"] === "inspect" &&
  Object.hasOwn(v, "value") &&
  Object.keys(v).every((k) => k === "kind" || k === "value")
    ? v["value"]
    : v

const formatFailure = (message: string, calls: readonly CallTrace[], logs: readonly string[]): string => {
  const parts = [message]
  if (logs.length) parts.push(`console:\n${logs.join("\n")}`)
  if (calls.length)
    parts.push(`host calls:\n${calls.map((c) => `- ${c.name} (${c.status}, ${Math.round(c.ms)}ms)`).join("\n")}`)
  return parts.join("\n\n")
}

const RECORD_DESCRIPTION =
  'Execute a JavaScript/TypeScript snippet in an isolated QuickJS sandbox with async/await and the `host` namespace. Return `{ kind: "inspect", value }` to inspect fetched data and continue in the next step, or return `{ kind: "commit", value }` to validate and finish the stage.'

const PROBE_DESCRIPTION =
  "Read data in isolated QuickJS with async/await and host. Return any JSON value. Only the separate commit tool can finish the stage."
export const createRunCodeTool = <T>({
  runCodeModeEffect,
  host,
  signal,
  seed,
  validateCommit,
  decideUsage,
}: {
  readonly runCodeModeEffect: RunCodeModeEffect
  readonly host: OffstageHost
  readonly signal: TurnSignal
  readonly seed: number
  readonly validateCommit?: (
    value: unknown,
  ) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
  readonly decideUsage: DecideUsageAccumulator
}): StageTool => {
  const description = validateCommit ? RECORD_DESCRIPTION : PROBE_DESCRIPTION
  const tool = stageTool(Schema.Struct({ code: Schema.String }), description, async ({ code }, ctx) => {
    const penultimate = ctx.step === ctx.maxSteps - 2
    const reminder =
      !validateCommit && penultimate ? { hint: "Final step remaining. Call commit next with your final result." } : {}
    const beforeDecide = { ...decideUsage }
    const abort = new AbortController()
    const onAbort = () => abort.abort()
    if (ctx.signal.aborted || signal.stopped()) abort.abort()
    else ctx.signal.addEventListener("abort", onAbort, { once: true })

    const stepDecideUsage = (): Usage | undefined => {
      const dIn = decideUsage.input - beforeDecide.input
      const dOut = decideUsage.output - beforeDecide.output
      const dCr = decideUsage.cacheRead - beforeDecide.cacheRead
      const dCw = decideUsage.cacheWrite - beforeDecide.cacheWrite
      const dRe = decideUsage.reasoning - beforeDecide.reasoning
      if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0 && dRe === 0) return undefined
      return { input: dIn, output: dOut, cacheRead: dCr, cacheWrite: dCw, ...(dRe ? { reasoning: dRe } : {}) }
    }

    try {
      const res = await Effect.runPromise(
        runCodeModeEffect(code, host.tools, signal, { seed, snapshot: host.snapshot }).pipe(
          Effect.map((ok) => ({ ok: true as const, value: ok })),
          Effect.catch((err: SandboxError) => Effect.succeed({ ok: false as const, err })),
        ),
        { signal: abort.signal },
      )
      const du = stepDecideUsage()
      if (!res.ok) {
        const detail: SandboxStepMeta = {
          calls: res.err.calls,
          console: res.err.console,
          ...(du && { decideUsage: du }),
        }
        return {
          ok: false as const,
          code: "sandbox_error",
          ...reminder,
          message: formatFailure(res.err.message, res.err.calls, res.err.console),
          detail,
        }
      }
      const sandbox: SandboxStepMeta = {
        calls: res.value.calls,
        console: res.value.console,
        ...(du && { decideUsage: du }),
      }
      const raw = res.value.value
      if (!validateCommit)
        return { ok: true, value: unwrapInspect(raw), ...reminder, detail: { ...sandbox, probe: true } }
      if (!isRecord(raw) || (raw["kind"] !== "inspect" && raw["kind"] !== "commit")) {
        return {
          ok: false as const,
          code: "invalid_protocol",
          message: formatFailure(
            'Script must return `{ kind: "inspect", value }` or `{ kind: "commit", value }`.',
            res.value.calls,
            res.value.console,
          ),
          detail: sandbox,
        }
      }
      if (raw["kind"] === "inspect") {
        return {
          ok: true as const,
          value: {
            kind: "inspect",
            value: raw["value"],
            ...(penultimate && {
              hint: 'Final step remaining: return `{ kind: "commit", value: ... }` now.',
            }),
          } satisfies RunCodeOutcome<T>,
          detail: sandbox,
        }
      }
      const checked = validateCommit(raw["value"])
      if (!checked.ok) {
        return {
          ok: false as const,
          code: "invalid_commit",
          message: formatFailure(checked.message, res.value.calls, res.value.console),
          detail: sandbox,
        }
      }
      return {
        ok: true as const,
        value: {
          kind: "commit",
          value: checked.value,
        } satisfies RunCodeOutcome<T>,
        detail: sandbox,
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort)
    }
  })
  return validateCommit ? tool : { ...tool, probe: true }
}
