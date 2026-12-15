import { Option, type Schema } from "effect"
import type { ProductId, ResourceId } from "../ids.ts"
import type { Phase } from "../session.ts"
import type { TurnEnd } from "../stage-state.ts"
import type { FieldMeta, JsonPatchOp } from "../state.ts"
import type { ViewSurface } from "./schema.ts"

export interface ResolvedMediaItem {
  readonly id: string
  readonly src?: string
  readonly label: string
  readonly aspect?: string
  readonly focus?: readonly [number, number]
}

export interface StageTurnEntry {
  readonly id: number
  readonly number: number
  readonly heading?: string
  readonly input: { readonly text: string; readonly note?: string }
  readonly prose: string
  readonly theaters: Readonly<Record<string, unknown>>
  readonly events: readonly string[]
}

export interface FrontendStatus {
  readonly phase: Phase | "idle"
  readonly busy: boolean
  readonly streaming: boolean
}

export interface FrontendSnapshot<
  TState = unknown,
  TDerived = Readonly<Record<string, unknown>>,
  TTheaters = Readonly<Record<string, unknown>>,
> {
  readonly view: {
    readonly id: string
    readonly surface: ViewSurface
    readonly latest: boolean
    readonly interactive: boolean
  }
  readonly status: FrontendStatus
  readonly state: TState
  readonly derived: TDerived
  readonly meta: Readonly<Record<string, FieldMeta>>
  readonly theaters: TTheaters
  readonly value?: unknown
  readonly turn: {
    readonly id: number | null
    readonly number: number
    readonly heading?: string
    readonly input: { readonly text: string; readonly note?: string }
    readonly prose: string
    readonly events: readonly string[]
    readonly end?: TurnEnd
  }
  readonly history?: readonly StageTurnEntry[]
  readonly names: Readonly<Record<string, string>>
  readonly media: {
    readonly portraits: Readonly<Record<string, ResolvedMediaItem>>
    readonly bgm?: ResolvedMediaItem
    readonly catalogs: Readonly<Record<string, Readonly<Record<string, ResolvedMediaItem>>>>
  }
  readonly composer: { readonly text: string; readonly note: string }
  readonly theme: { readonly scheme: "light" | "dark" }
}

export type HostToGuestMessage =
  | {
      readonly kind: "snapshot"
      readonly reason: "init" | "update" | "checkout"
      readonly snapshot: FrontendSnapshot
      readonly tokensCss?: string
    }
  | { readonly kind: "prose:delta"; readonly delta: string; readonly prose: string; readonly turnNumber: number }
  | { readonly kind: "status:change"; readonly status: FrontendStatus }
  | {
      readonly kind: "state:patch"
      readonly patches: readonly JsonPatchOp[]
      readonly before: unknown
      readonly after: unknown
      readonly derived: Readonly<Record<string, unknown>>
      readonly meta: Readonly<Record<string, FieldMeta>>
      readonly events: readonly string[]
    }
  | { readonly kind: "theater:update"; readonly theaterId: string; readonly value: unknown }
  | { readonly kind: "theme:change"; readonly scheme: "light" | "dark"; readonly tokensCss: string }
  | { readonly kind: "composer:change"; readonly text: string; readonly note: string }
  | {
      readonly kind: "ack"
      readonly reqId: number
      readonly ok: boolean
      readonly snapshot?: FrontendSnapshot
      readonly error?: string
    }

export type FrontendRpcCall =
  | {
      readonly method: "send"
      readonly text: string
      readonly note?: string
      readonly invoke?: readonly ResourceId[]
    }
  | {
      readonly method: "demand"
      readonly theaterId: ProductId
    }
  | {
      readonly method: "act"
      readonly type: string
      readonly payload?: Schema.Json
    }

export type FrontendDiagnostic =
  | {
      readonly kind: "runtime-error"
      readonly viewId: string
      readonly message: string
      readonly line?: number
      readonly column?: number
      readonly stack?: string
    }
  | {
      readonly kind: "console"
      readonly viewId: string
      readonly level: "log" | "warn" | "error"
      readonly text: string
    }
  | {
      readonly kind: "contract-warn"
      readonly viewId: string
      readonly code: string
      readonly message: string
    }

export type GuestToHostMessage =
  | { readonly kind: "ready"; readonly height: number }
  | { readonly kind: "resize"; readonly height: number }
  | { readonly kind: "fill"; readonly text?: string; readonly note?: string }
  | { readonly kind: "lightbox"; readonly catalog: string; readonly item: string }
  | { readonly kind: "rpc"; readonly reqId: number; readonly call: FrontendRpcCall }
  | { readonly kind: "diagnostic"; readonly diagnostic: FrontendDiagnostic }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isProductId = (v: unknown): v is ProductId => typeof v === "string" && v.length > 0
const isResourceId = (v: unknown): v is ResourceId => typeof v === "string" && v.length > 0
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v)

const decodeRpcCall = (raw: unknown): FrontendRpcCall | undefined => {
  if (!isRecord(raw)) return undefined
  if (raw.method === "send") {
    if (typeof raw.text !== "string") return undefined
    if (raw.note !== undefined && typeof raw.note !== "string") return undefined
    if (raw.invoke !== undefined && (!Array.isArray(raw.invoke) || !raw.invoke.every(isResourceId))) return undefined
    return {
      method: "send",
      text: raw.text,
      ...(raw.note !== undefined ? { note: raw.note } : {}),
      ...(raw.invoke !== undefined ? { invoke: raw.invoke } : {}),
    }
  }
  if (raw.method === "demand") {
    if (!isProductId(raw.theaterId)) return undefined
    return { method: "demand", theaterId: raw.theaterId }
  }
  if (raw.method === "act") {
    if (typeof raw.type !== "string") return undefined
    return {
      method: "act",
      type: raw.type,
      ...(raw.payload !== undefined ? { payload: raw.payload as Schema.Json } : {}),
    }
  }
  return undefined
}

const decodeDiagnostic = (raw: unknown): FrontendDiagnostic | undefined => {
  if (!isRecord(raw) || typeof raw.viewId !== "string") return undefined
  if (raw.kind === "runtime-error") {
    if (typeof raw.message !== "string") return undefined
    if (raw.line !== undefined && !isInt(raw.line)) return undefined
    if (raw.column !== undefined && !isInt(raw.column)) return undefined
    if (raw.stack !== undefined && typeof raw.stack !== "string") return undefined
    return {
      kind: "runtime-error",
      viewId: raw.viewId,
      message: raw.message,
      ...(raw.line !== undefined ? { line: raw.line } : {}),
      ...(raw.column !== undefined ? { column: raw.column } : {}),
      ...(raw.stack !== undefined ? { stack: raw.stack } : {}),
    }
  }
  if (raw.kind === "console") {
    if ((raw.level !== "log" && raw.level !== "warn" && raw.level !== "error") || typeof raw.text !== "string") {
      return undefined
    }
    return { kind: "console", viewId: raw.viewId, level: raw.level, text: raw.text }
  }
  if (raw.kind === "contract-warn") {
    if (typeof raw.code !== "string" || typeof raw.message !== "string") return undefined
    return { kind: "contract-warn", viewId: raw.viewId, code: raw.code, message: raw.message }
  }
  return undefined
}

/** Browser-safe guest message validator (keeps `runtime/src/ids.ts` type-only in client bundles). */
export const decodeGuestMessage = (raw: unknown): Option.Option<GuestToHostMessage> => {
  if (!isRecord(raw)) return Option.none()
  if (raw.kind === "ready" || raw.kind === "resize") {
    return typeof raw.height === "number" && Number.isFinite(raw.height)
      ? Option.some({ kind: raw.kind, height: raw.height })
      : Option.none()
  }
  if (raw.kind === "fill") {
    if (raw.text !== undefined && typeof raw.text !== "string") return Option.none()
    if (raw.note !== undefined && typeof raw.note !== "string") return Option.none()
    return Option.some({
      kind: "fill",
      ...(raw.text !== undefined ? { text: raw.text } : {}),
      ...(raw.note !== undefined ? { note: raw.note } : {}),
    })
  }
  if (raw.kind === "lightbox") {
    return typeof raw.catalog === "string" && typeof raw.item === "string"
      ? Option.some({ kind: "lightbox", catalog: raw.catalog, item: raw.item })
      : Option.none()
  }
  if (raw.kind === "rpc") {
    if (!isInt(raw.reqId)) return Option.none()
    const call = decodeRpcCall(raw.call)
    return call ? Option.some({ kind: "rpc", reqId: raw.reqId, call }) : Option.none()
  }
  if (raw.kind === "diagnostic") {
    const diagnostic = decodeDiagnostic(raw.diagnostic)
    return diagnostic ? Option.some({ kind: "diagnostic", diagnostic }) : Option.none()
  }
  return Option.none()
}
