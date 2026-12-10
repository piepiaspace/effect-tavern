import { Schema } from "effect"

export type Json = Schema.Json
export type HostTools = Readonly<Record<string, (args: readonly Json[], signal: AbortSignal) => Json | Promise<Json>>>

export interface Budget {
  cpuMs: number
  timeoutMs: number
  memoryBytes: number
  maxBytes: number
  maxCalls: number
  maxDecisions: number
}
export type Policy = Partial<Budget> & { seed?: number }
export const PURE: Budget = {
  cpuMs: 10,
  timeoutMs: 10,
  memoryBytes: 8 << 20,
  maxBytes: 256 << 10,
  maxCalls: 0,
  maxDecisions: 0,
}
export const OFFSTAGE: Budget = {
  cpuMs: 500,
  timeoutMs: 30000,
  memoryBytes: 32 << 20,
  maxBytes: 256 << 10,
  maxCalls: 32,
  maxDecisions: 4,
}

export function limits(defaults: Budget, policy: Policy) {
  const budget = { ...defaults }
  for (const key of Object.keys(defaults) as (keyof Budget)[]) {
    const n = policy[key] ?? defaults[key]
    if (!Number.isSafeInteger(n) || n < (key === "maxCalls" || key === "maxDecisions" ? 0 : 1) || n > defaults[key])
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

export function encode(value: unknown, max: number): string {
  const text = JSON.stringify(value, (_key, v: unknown) => {
    if (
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
  return checkSize(text, max)
}

export interface Start {
  source: string
  names: string[]
  budget: ReturnType<typeof limits>
}
export type GuestEvent =
  | { kind: "call"; id: number; name: string; args: Json[] }
  | { kind: "log"; text: string }
  | { kind: "done"; value: Json }
  | { kind: "error"; message: string }
export type Reply = { id: number; ok: true; value: Json } | { id: number; ok: false; message: string }
export interface CallTrace {
  name: string
  status: "ok" | "error" | "cancelled"
  ms: number
}
export interface RunResult {
  value: Json
  calls: readonly CallTrace[]
  console: readonly string[]
}
export class SandboxError extends Schema.TaggedError<SandboxError>()("tavern/SandboxError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect({ excludeCause: true })),
  calls: Schema.Array(
    Schema.Struct({ name: Schema.String, status: Schema.Literals(["ok", "error", "cancelled"]), ms: Schema.Number }),
  ),
  console: Schema.Array(Schema.String),
}) {}

export function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
