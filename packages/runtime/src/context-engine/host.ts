// Main-thread async `host.{lore, history, notes, decide}` bridge + sync `Start.snapshot` assembly and `code_run` LoopTool.
import type { BoundDecision, Question } from "@effect-tavern/provider/src/decide.ts"
import { type LoopTool, loopTool } from "@effect-tavern/provider/src/tools.ts"
import type { Usage } from "@effect-tavern/provider/src/fault.ts"
import { Effect, Schema, Semaphore } from "effect"
import { DEFAULT_TOOL_EXEC_MS } from "../agent-core/budget.ts"
import { NodeId } from "../ids.ts"
import { loreSearchLimit } from "../context-search.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import {
  SandboxError,
  type CallTrace,
  type HostTools,
  type RunCodeModeEffect,
  type SandboxSnapshot,
} from "../sandbox/index.ts"
import type { Json } from "../sandbox/policy.ts"
import type { CapabilityPack, EvidenceLedger } from "../agents/index.ts"
import { grantedView, type StageView } from "./stage-view.ts"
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
  readonly view: StageView
  readonly capabilities: ReadonlySet<CapabilityPack>
  readonly decision?: BoundDecision
  readonly decideUsage?: DecideUsageAccumulator
  /** Filled with the keys of the notes `host.notes.read` gave back whole. */
  readonly readNotes?: Set<string>
}

export interface OffstageHost {
  readonly tools: HostTools
  readonly snapshot?: SandboxSnapshot
}

/** Assemble sync `Start.snapshot` (`host.state.*`) and main-thread async RPC bridges (`host.{lore, history, notes, decide}`). */
export const createOffstageHost = (opts: OffstageHostOptions): OffstageHost => {
  const { view, capabilities, decision, decideUsage, readNotes } = opts
  const { state, history, lore: lookup, notes } = grantedView(view, capabilities)
  const semaphore = Semaphore.makeUnsafe(MAX_DECIDE_CONCURRENCY)
  const snapshot: SandboxSnapshot = {
    state: asJson(state?.current() ?? {}),
    ...(state?.news !== undefined && { newsState: asJson(state.news) }),
    derived: asJson(state?.derived ?? {}) as Readonly<Record<string, Json>>,
  }

  const tools: HostTools = {
    ...(state && { "state.diff": ([rawSince]) => asJson(state.diff(rawSince)) }),
    ...(lookup && {
      "lore.catalog": () => asJson(lookup.units()),
      "lore.search": ([query, rawLimit]) => {
        if (typeof query !== "string") throw new TypeError("host.lore.search(query, limit?): query must be a string")
        return asJson(lookup.search(query, "all", loreSearchLimit(rawLimit)))
      },
      "lore.read": ([rawIds]) => {
        if (!Array.isArray(rawIds) || !rawIds.every((x) => typeof x === "string"))
          throw new TypeError("host.lore.read(ids): ids must be an array of resourceId strings")
        // Strictly read-only peek: zero delivery/disclosure side effects.
        const res = lookup.peek(rawIds)
        if (!res.ok) throw new Error(res.message)
        return asJson(res.value)
      },
    }),
    ...(history && {
      "history.recent": ([rawTurns]) => asJson(history.recent(rawTurns)),
      "history.search": ([query, rawOpts]) => {
        if (typeof query !== "string") throw new TypeError("host.history.search(query, opts?): query must be a string")
        const optsObj = typeof rawOpts === "number" ? { limit: rawOpts } : isRecord(rawOpts) ? rawOpts : {}
        return asJson(
          history.search(query, {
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
          history.window(NodeId.make(rawAround), {
            before: typeof optsObj["before"] === "number" ? optsObj["before"] : undefined,
            after: typeof optsObj["after"] === "number" ? optsObj["after"] : undefined,
            maxBytes: typeof optsObj["maxBytes"] === "number" ? optsObj["maxBytes"] : undefined,
          }),
        )
      },
    }),
    ...(notes && {
      "notes.list": ([prefix]) => asJson(notes.list(prefix)),
      "notes.search": ([query]) => asJson(notes.search(query)),
      "notes.read": ([keys]) => {
        const result = notes.read(keys)
        for (const note of result) if (!note.truncated) readNotes?.add(note.key)
        return asJson(result)
      },
    }),

    ...(capabilities.has("decide") && {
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
    }),
  }

  return { tools, ...(state && { snapshot }) }
}

export interface SandboxStepMeta {
  readonly probe?: true
  readonly calls: readonly CallTrace[]
  readonly console: readonly string[]
  readonly decideUsage?: Usage
}

export const isRunCodeCommit = (v: unknown): v is { readonly kind: "commit" } => isRecord(v) && v["kind"] === "commit"

/** Unwrap an optional `{ kind: "inspect", value }` envelope returned by habit in probe-only `code_run`. */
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
let cachedRunCodeInput: Schema.Struct<{ readonly code: typeof Schema.String }> | undefined
const getRunCodeInput = () => (cachedRunCodeInput ??= Schema.Struct({ code: Schema.String }))
export const createRunCodeTool = <T>({
  runCodeModeEffect,
  host,
  signal,
  seed,
  validateCommit,
  decideUsage,
  ledger,
}: {
  readonly runCodeModeEffect: RunCodeModeEffect
  readonly host: (read: Set<string>) => OffstageHost
  readonly signal: TurnSignal
  readonly seed: number
  readonly validateCommit?: (
    value: unknown,
  ) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
  readonly ledger?: EvidenceLedger
  readonly decideUsage: DecideUsageAccumulator
}): LoopTool => {
  const description = validateCommit ? RECORD_DESCRIPTION : PROBE_DESCRIPTION
  const tool = loopTool(getRunCodeInput(), description, async ({ code }, ctx) => {
    const penultimate = ctx.maxSteps !== undefined && ctx.step === ctx.maxSteps - 2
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
      const pending = new Set<string>()
      const { tools, snapshot } = host(pending)
      const res = await Effect.runPromise(
        runCodeModeEffect(code, tools, signal, { seed, snapshot }).pipe(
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
      if (ledger)
        ctx.onAccepted?.(() => {
          for (const key of pending) ledger.acceptNote(key)
        })
      if (!validateCommit) return { ok: true, value: unwrapInspect(raw), detail: { ...sandbox, probe: true } }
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
        if (ctx.finalizeReserve)
          return {
            ok: false as const,
            code: "finalize_only",
            message: "code_run inspect is unavailable in the Finalize Reserve step; return a commit now.",
            detail: sandbox,
          }
        return {
          ok: true as const,
          value: {
            kind: "inspect",
            value: raw["value"],
            ...(penultimate && {
              hint: 'Final step remaining: return `{ kind: "commit", value: ... }` now.',
            }),
          },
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
        },
        detail: { ...sandbox, committed: checked.value },
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort)
    }
  })
  // `code_run` can inspect or commit. It is a probe unless its result matches the stage's alternate completion
  // predicate (`isRunCodeCommit`), so the Finalize Reserve prompt and runner keep the inspect path closed.
  return { ...tool, probe: true, execMs: DEFAULT_TOOL_EXEC_MS }
}
