import { Schema } from "effect"
import { ProductId, ResourceId } from "../ids.ts"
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

export const FrontendRpcCall = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("send"),
    text: Schema.String,
    note: Schema.optionalKey(Schema.String),
    invoke: Schema.optionalKey(Schema.Array(ResourceId)),
  }),
  Schema.Struct({
    method: Schema.Literal("demand"),
    theaterId: ProductId,
  }),
  Schema.Struct({
    method: Schema.Literal("act"),
    type: Schema.String,
    payload: Schema.optionalKey(Schema.Json),
  }),
])
export type FrontendRpcCall = typeof FrontendRpcCall.Type

export const FrontendDiagnostic = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runtime-error"),
    viewId: Schema.String,
    message: Schema.String,
    line: Schema.optionalKey(Schema.Int),
    column: Schema.optionalKey(Schema.Int),
    stack: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("console"),
    viewId: Schema.String,
    level: Schema.Literals(["log", "warn", "error"]),
    text: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("contract-warn"),
    viewId: Schema.String,
    code: Schema.String,
    message: Schema.String,
  }),
])
export type FrontendDiagnostic = typeof FrontendDiagnostic.Type

export const GuestToHostMessage = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("ready"), height: Schema.Finite }),
  Schema.Struct({ kind: Schema.Literal("resize"), height: Schema.Finite }),
  Schema.Struct({
    kind: Schema.Literal("fill"),
    text: Schema.optionalKey(Schema.String),
    note: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ kind: Schema.Literal("lightbox"), catalog: Schema.String, item: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("rpc"), reqId: Schema.Int, call: FrontendRpcCall }),
  Schema.Struct({ kind: Schema.Literal("diagnostic"), diagnostic: FrontendDiagnostic }),
])
export type GuestToHostMessage = typeof GuestToHostMessage.Type

export const decodeGuestMessage = Schema.decodeUnknownOption(GuestToHostMessage)
