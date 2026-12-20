import { Schema } from "effect"

export type Json = Schema.Json
type HostValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly HostValue[]
  | { readonly [key: string]: HostValue }
type HostCall = (args: readonly (Json | undefined)[], signal: AbortSignal) => HostValue | Promise<HostValue>
export type HostTools = Readonly<Record<string, HostCall | { quota: "decision"; run: HostCall }>>

export interface Budget {
  cpuMs: number
  timeoutMs: number
  memoryBytes: number
  maxBytes: number
  maxCalls: number
  maxLogs: number
  maxDecisions: number
}
export type Policy = Partial<Budget> & { seed?: number }
/** Card logic, run synchronously. The time limit only stops a runaway loop. It is wall time, so it is set far above what
 *  a rule needs: a busy machine must not fail a sound one. */
export const PURE: Budget = {
  cpuMs: 1000,
  timeoutMs: 1000,
  memoryBytes: 8 << 20,
  maxBytes: 256 << 10,
  maxCalls: 0,
  maxLogs: 0,
  maxDecisions: 0,
}
export const OFFSTAGE: Budget = {
  cpuMs: 500,
  timeoutMs: 30000,
  memoryBytes: 32 << 20,
  maxBytes: 256 << 10,
  maxCalls: 32,
  maxLogs: 256,
  maxDecisions: 4,
}

export function limits(defaults: Budget, policy: Policy) {
  const budget = { ...defaults }
  for (const key of Object.keys(defaults) as (keyof Budget)[]) {
    const n = policy[key] ?? defaults[key]
    if (
      !Number.isSafeInteger(n) ||
      n < (key === "maxCalls" || key === "maxDecisions" || key === "maxLogs" ? 0 : 1) ||
      n > defaults[key]
    )
      throw new RangeError(`Invalid sandbox budget: ${key}`)
    budget[key] = n
  }
  const seed = policy.seed ?? 0
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError("Expected a uint32 seed")
  return { ...budget, seed }
}

const encoder = new TextEncoder()
export function checkSize(text: string, max: number) {
  if (text.length > max || encoder.encode(text).byteLength > max) throw new RangeError("Sandbox byte limit exceeded")
  return text
}

// This closed function is also installed in QuickJS. Keep it independent of host bindings.
/** `stringifyJson` as source for the guest programs: a function's own text is not there to read in a binary built
 *  without it (`--no-compile-function-source`). */
export const STRINGIFY_JSON_SOURCE = String.raw`function stringifyJson(value) {
  return JSON.stringify(value, (_key, v) => {
    if (
      v === undefined ||
      v === null ||
      typeof v === "boolean" ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "object" &&
        (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null))
    )
      return v
    throw new TypeError("Expected a JSON value")
  })
}`

function stringifyJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (
      v === undefined ||
      v === null ||
      typeof v === "boolean" ||
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "object" &&
        (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null))
    )
      return v
    throw new TypeError("Expected a JSON value")
  })
}

export function encode(value: unknown, max: number): string {
  const text = stringifyJson(value)
  if (text === undefined) throw new TypeError("Expected a JSON value")
  return checkSize(text, max)
}

export interface SandboxSnapshot {
  readonly state?: Json
  readonly newsState?: Json
  readonly derived?: Readonly<Record<string, Json>>
}

export interface Start {
  source: string
  names: string[]
  decisions: string[]
  budget: ReturnType<typeof limits>
  snapshot?: SandboxSnapshot
}
export type GuestEvent =
  | { kind: "call"; id: number; name: string; args: Json[]; absent?: number[] }
  | { kind: "log"; text: string }
  | { kind: "done"; value?: Json }
  | { kind: "error"; message: string }
/** A host call's answer. A refusal carries what a direct call's error carries beside its message: its `code`, and the
 *  `fault` a model call names. */
export type Reply =
  | { id: number; ok: true; value?: Json }
  | { id: number; ok: false; message: string; code?: string; fault?: Json }
const CallTrace = Schema.Struct({
  name: Schema.String,
  status: Schema.mutableKey(Schema.Literals(["ok", "error", "cancelled"])),
  ms: Schema.mutableKey(Schema.Number),
})
export type CallTrace = typeof CallTrace.Type
export interface RunResult {
  value: Json | undefined
  calls: readonly CallTrace[]
  console: readonly string[]
}
export class SandboxError extends Schema.TaggedError<SandboxError>()("tavern/SandboxError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
  calls: Schema.Array(CallTrace),
  console: Schema.Array(Schema.String),
}) {}

/** What a refused host call carries beside its message, as a direct call's error does: its `code` (a CapabilityError's),
 *  and the `fault` a model call names when it is JSON within the budget. */
export function refusalOf(error: unknown, maxBytes: number): { code?: string; fault?: Json } {
  if (error === null || typeof error !== "object") return {}
  const { code, fault } = error as { readonly code?: unknown; readonly fault?: unknown }
  let json: Json | undefined
  try {
    json = fault === undefined ? undefined : (JSON.parse(encode(fault, maxBytes)) as Json)
  } catch {
    json = undefined
  }
  return { ...(typeof code === "string" && { code }), ...(json !== undefined && { fault: json }) }
}

export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
