import { Schema } from "effect"
import type { ConnectionCode } from "@effect-tavern/provider/src/connection-errors.ts"
import { ProtocolConflictItem } from "@effect-tavern/provider/src/protocol.ts"
import {
  packSections,
  transferReasons,
  type PackSection,
  type TransferReason,
} from "@effect-tavern/runtime/src/pack-assets.ts"
import { type Key, t } from "./i18n.ts"

export interface PackTransferFailure extends Error {
  readonly _tag: "tavern/PackTransferError"
  readonly code: "pack-transfer"
  readonly reason: TransferReason
  readonly section?: PackSection
  readonly index?: number
}

export const isPackTransferError = (error: unknown): error is PackTransferFailure =>
  error instanceof Error &&
  "_tag" in error &&
  error._tag === "tavern/PackTransferError" &&
  "reason" in error &&
  typeof error.reason === "string"

export interface CardDiagnostic {
  readonly level?: string
  readonly rule?: string
  readonly path?: string
  readonly message: string
}

export const cardDiagnostics = (e: unknown): readonly CardDiagnostic[] =>
  e instanceof Error && "diagnostics" in e && Array.isArray(e.diagnostics)
    ? (e.diagnostics as readonly CardDiagnostic[])
    : []

interface FailureDetails {
  code?: string
  limit?: number
  revision?: string
  diagnostics?: readonly CardDiagnostic[]
  conflicts?: readonly ProtocolConflictItem[]
}
const validConflicts = Schema.is(Schema.Array(ProtocolConflictItem))

// HTTP failures have the same meaning for JSON requests and failed SSE handshakes.
export const responseError = async (response: Response): Promise<Error & FailureDetails> => {
  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    /* A proxy can return plain text instead of the server envelope. */
  }
  const error: Error & FailureDetails = new Error(
    body && typeof body === "object" && "message" in body && typeof body.message === "string"
      ? body.message || `HTTP ${response.status}`
      : text.trim() || `HTTP ${response.status}`,
  )
  if (body && typeof body === "object" && "code" in body && typeof body.code === "string") {
    error.code = body.code
    if (body.code === "protocol-conflict" && "conflicts" in body && validConflicts(body.conflicts))
      error.conflicts = body.conflicts
    if ("limit" in body && typeof body.limit === "number" && Number.isFinite(body.limit) && body.limit > 0) {
      error.limit = body.limit
    }
    // refused as stale: where the story stands now
    if ("revision" in body && typeof body.revision === "string") error.revision = body.revision
    if (body.code === "card-invalid" && "diagnostics" in body && Array.isArray(body.diagnostics)) {
      error.diagnostics = body.diagnostics.filter(
        (d): d is CardDiagnostic => !!d && typeof d === "object" && typeof (d as CardDiagnostic).message === "string",
      )
    }
    if (body.code === "pack-transfer" && "reason" in body) {
      const reason = transferReasons.find((r) => r === body.reason)
      const section = "section" in body ? packSections.find((s) => s === body.section) : undefined
      const index =
        "index" in body && typeof body.index === "number" && Number.isSafeInteger(body.index) && body.index >= 0
          ? body.index
          : undefined
      if (reason) {
        return Object.assign(new Error(error.message), {
          _tag: "tavern/PackTransferError" as const,
          code: "pack-transfer" as const,
          reason,
          ...(section !== undefined ? { section } : {}),
          ...(index !== undefined ? { index } : {}),
        })
      }
    }
  }
  return error
}
/** A stream that ended, or never began, before saying what it was asked for: worded by its code (failure.ts). */
export const streamLost = () => Object.assign(new Error("connectionLost"), { code: "connectionLost" })
const REFUSED: Record<string, Key> = {
  connectionLost: "app.connectionLost",
  "pack-palette-full": "packs.paletteFull",
  "pack-palette-tag": "packs.paletteInvalid",
  "pack-palette-active": "packs.paletteActive",
}
/** Why a model has no connection, in the client's words: the settings' URL preview and a failed chat turn read it. */
export const CONNECTION_REFUSED: Record<ConnectionCode, Key> = {
  "provider-missing": "providers.providerMissing",
  "provider-disabled": "providers.providerDisabled",
  "provider-no-model": "providers.providerNoModel",
  "provider-no-endpoint": "providers.providerNoEndpoint",
  "provider-no-key": "providers.providerNoKey",
  "url-empty": "providers.urlEmpty",
  "url-invalid": "providers.urlInvalid",
  "url-scheme": "providers.urlScheme",
  "url-credentials": "providers.urlCredentials",
  "url-fragment": "providers.urlFragment",
  "url-query": "providers.urlQuery",
  "url-operation": "providers.urlOperation",
  "url-origin": "providers.urlOrigin",
}
/** What a thrown error says to a reader: only the client's words, even for a proxy or parse failure. */
export const errorText = (e: unknown): string => {
  const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : ""
  if (Object.hasOwn(REFUSED, code)) return t(REFUSED[code])
  return t("common.actionFailed")
}
export const responseValue = async <T>(response: Response): Promise<T> => {
  if (!response.ok) throw await responseError(response)
  try {
    return (await response.json()) as T
  } catch {
    throw new Error(`HTTP ${response.status}: invalid JSON`)
  }
}
