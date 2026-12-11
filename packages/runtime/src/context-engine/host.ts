// Main-thread `host.{state, lore, history, decide}` bridge assembly and `run_code` StageTool for Tier 1 Code Mode.
import { type BoundDecision, type Question, type StageTool, type Usage, stageTool } from "@effect-tavern/provider"
import { Effect, Schema } from "effect"
import type { contextLookup } from "../context.ts"
import { NodeId } from "../ids.ts"
import { textOf as proseOf, type StageNotebook, type Turn } from "../journal.ts"
import type { TurnSignal } from "../pipeline/signal.ts"
import { SandboxError, type CallTrace, type HostTools, type RunCodeModeEffect } from "../sandbox/index.ts"
import type { Json } from "../sandbox/policy.ts"
import { getAtPointer } from "../state.ts"
import { searchBm25 } from "./bm25.ts"
import type { StoryEvidencePort } from "./evidence.ts"

export { CODE_MODE_PROMPTS, HOST_TS_DECLARATION } from "./prompts.ts"

const MAX_DECIDE_CONCURRENCY = 4

const createSemaphore = (max: number) => {
  let active = 0
  const waiters: (() => void)[] = []
  return {
    acquire: () =>
      active < max
        ? (active++, Promise.resolve())
        : new Promise<void>((resolve) => {
            waiters.push(() => {
              active++
              resolve()
            })
          }),
    release: () => {
      active--
      const next = waiters.shift()
      if (next) next()
    },
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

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

const isTurnInput = (input: Turn["input"]): boolean =>
  input.text !== "" || input.note !== undefined || (input.invoke !== undefined && input.invoke.length > 0)

export interface DecideUsageAccumulator {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  calls: number
}

export interface OffstageHostOptions {
  /** Explicit branch anchor node (pre-turn = parent, post-turn/sleep = current node). Never story.head. */
  readonly anchorNodeId: NodeId | null
  /** Branch path from root to anchorNodeId (inclusive). */
  readonly anchorPath: readonly Turn[]
  readonly evidence: StoryEvidencePort
  readonly state: Schema.Json
  readonly derived: Readonly<Record<string, unknown>>
  readonly notebook?: StageNotebook
  readonly lookup?: ReturnType<typeof contextLookup>
  readonly decision?: BoundDecision
  readonly decideUsage?: DecideUsageAccumulator
}

export const emptyDecideUsage = (): DecideUsageAccumulator => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  calls: 0,
})

/** Assemble main-thread `host.{state, lore, history, decide}` tools bound to an explicit `(anchorNodeId, anchorPath)`. */
export const createOffstageHost = (opts: OffstageHostOptions): HostTools => {
  const { anchorNodeId, anchorPath, evidence, state, derived, notebook, lookup, decision, decideUsage } = opts
  const semaphore = createSemaphore(MAX_DECIDE_CONCURRENCY)

  const recentTurns = (rawCount?: unknown) => {
    const requested = typeof rawCount === "number" && Number.isFinite(rawCount) ? Math.floor(rawCount) : 5
    const limit = Math.max(1, Math.min(10, requested))
    let turn = 0
    const numbered = anchorPath.map((node) => {
      if (isTurnInput(node.input)) turn++
      return { nodeId: Number(node.id), turn, input: node.input.text ?? "", prose: proseOf(node.reply) }
    })
    return numbered.slice(-limit)
  }

  return {
    "state.get": () => asJson(state),
    "state.pointer": ([path]) => {
      if (typeof path !== "string") throw new TypeError("host.state.pointer(path): path must be a string")
      return asJson(getAtPointer(state, path) ?? null)
    },
    "state.derived": () => asJson(derived),
    "state.notebook": () => asJson(notebook ?? null),

    "lore.catalog": () => asJson(lookup ? lookup.units() : []),
    "lore.search": ([query, rawLimit]) => {
      if (typeof query !== "string") throw new TypeError("host.lore.search(query, limit?): query must be a string")
      if (!lookup) return []
      const limit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit) ? Math.max(1, Math.min(16, Math.floor(rawLimit))) : 8
      const units = lookup.units()
      const docs = lookup.searchDocs()
      const hits = searchBm25(query, docs, limit)
      return asJson(
        hits.map(({ doc }) => {
          const unit = units.find((u) => u.resourceId === doc.id)
          return {
            resourceId: doc.id,
            title: doc.title,
            ...(doc.summary && { summary: doc.summary }),
            ...(unit?.resident && { resident: true as const }),
            ...(unit?.sections?.length && {
              sections: unit.sections.map((s) => ({ resourceId: s.resourceId, title: s.title })),
            }),
          }
        }),
      )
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
        await semaphore.acquire()
        try {
          abortSignal.throwIfAborted()
          const result = await Effect.runPromise(decision.decide(contextStr, questions, { maxRetries: 0 }))
          if (decideUsage) {
            decideUsage.input += result.usage.input
            decideUsage.output += result.usage.output
            decideUsage.cacheRead += result.usage.cacheRead
            decideUsage.cacheWrite += result.usage.cacheWrite
            decideUsage.calls += 1
          }
          return asJson(result.answers)
        } finally {
          semaphore.release()
        }
      },
    },
  }
}

export interface SandboxStepMeta {
  readonly calls: readonly CallTrace[]
  readonly console: readonly string[]
  readonly decideUsage?: Usage
}

export type RunCodeOutcome<T> =
  | { readonly kind: "inspect"; readonly value: unknown; readonly sandbox: SandboxStepMeta; readonly hint?: string }
  | { readonly kind: "commit"; readonly value: T; readonly sandbox: SandboxStepMeta }

export const isRunCodeCommit = (v: unknown): v is { readonly kind: "commit"; readonly value: unknown } =>
  isRecord(v) && v["kind"] === "commit"

const formatFailure = (message: string, calls: readonly CallTrace[], logs: readonly string[]): string => {
  const parts = [message]
  if (logs.length) parts.push(`console:\n${logs.join("\n")}`)
  if (calls.length)
    parts.push(`host calls:\n${calls.map((c) => `- ${c.name} (${c.status}, ${Math.round(c.ms)}ms)`).join("\n")}`)
  return parts.join("\n\n")
}

const RUN_CODE_TOOL_DESCRIPTION =
  'Execute a JavaScript/TypeScript snippet in an isolated QuickJS sandbox with async/await and the `host` namespace. Return `{ kind: "inspect", value }` to inspect fetched data and continue in the next step, or return `{ kind: "commit", value }` to validate and finish the stage.'

/** Constant-description `run_code` StageTool implementing the `{ kind: "inspect" | "commit" }` protocol. */
export const createRunCodeTool = <T>({
  runCodeModeEffect,
  host,
  signal,
  seed,
  maxSteps,
  validateCommit,
  decideUsage,
}: {
  readonly runCodeModeEffect: RunCodeModeEffect
  readonly host: HostTools
  readonly signal: TurnSignal
  readonly seed: number
  readonly maxSteps: number
  readonly validateCommit: (
    value: unknown,
  ) => { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }
  readonly decideUsage: DecideUsageAccumulator
}): StageTool => {
  let stepCount = 0
  return stageTool(Schema.Struct({ code: Schema.String }), RUN_CODE_TOOL_DESCRIPTION, async ({ code }, ctx) => {
    stepCount++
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
      if (dIn === 0 && dOut === 0 && dCr === 0 && dCw === 0) return undefined
      return { input: dIn, output: dOut, cacheRead: dCr, cacheWrite: dCw }
    }

    try {
      const res = await Effect.runPromise(
        runCodeModeEffect(code, host, abort.signal, { seed }).pipe(
          Effect.map((ok) => ({ ok: true as const, value: ok })),
          Effect.catch((err: SandboxError) => Effect.succeed({ ok: false as const, err })),
        ),
      )
      const du = stepDecideUsage()
      if (!res.ok) {
        return {
          ok: false as const,
          code: "sandbox_error",
          message: formatFailure(res.err.message, res.err.calls, res.err.console),
        }
      }
      const sandbox: SandboxStepMeta = {
        calls: res.value.calls,
        console: res.value.console,
        ...(du && { decideUsage: du }),
      }
      const raw = res.value.value
      if (!isRecord(raw) || (raw["kind"] !== "inspect" && raw["kind"] !== "commit")) {
        return {
          ok: false as const,
          code: "invalid_protocol",
          message: formatFailure(
            'Script must return `{ kind: "inspect", value }` or `{ kind: "commit", value }`.',
            res.value.calls,
            res.value.console,
          ),
        }
      }
      if (raw["kind"] === "inspect") {
        const isPenultimate = stepCount >= maxSteps - 1
        return {
          ok: true as const,
          value: {
            kind: "inspect",
            value: raw["value"],
            sandbox,
            ...(isPenultimate && {
              hint: 'Final step remaining: return `{ kind: "commit", value: ... }` now.',
            }),
          } satisfies RunCodeOutcome<T>,
        }
      }
      const checked = validateCommit(raw["value"])
      if (!checked.ok) {
        return {
          ok: false as const,
          code: "invalid_commit",
          message: formatFailure(checked.message, res.value.calls, res.value.console),
        }
      }
      return {
        ok: true as const,
        value: {
          kind: "commit",
          value: checked.value,
          sandbox,
        } satisfies RunCodeOutcome<T>,
      }
    } finally {
      ctx.signal.removeEventListener("abort", onAbort)
    }
  })
}
