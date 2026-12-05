import type { PackSection, TransferReason } from "@effect-tavern/runtime/src/pack-assets.ts"
import { t } from "./i18n.ts"

const PACK_SECTIONS: readonly PackSection[] = ["entries", "products", "lexicon", "snippets", "format"]
const TRANSFER_REASONS: readonly TransferReason[] = [
  "invalid-request",
  "invalid-file",
  "palette-full",
  "invalid-item",
  "duplicate-id",
  "missing-pack",
  "same-pack",
  "empty-selection",
  "missing-item",
]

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

// HTTP failures have the same meaning for JSON requests and failed SSE handshakes.
export const responseError = async (response: Response): Promise<Error & { code?: string }> => {
  const text = await response.text()
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    /* A proxy can return plain text instead of the server envelope. */
  }
  const error: Error & { code?: string } = new Error(
    body && typeof body === "object" && "message" in body && typeof body.message === "string"
      ? body.message || `HTTP ${response.status}`
      : text.trim() || `HTTP ${response.status}`,
  )
  if (body && typeof body === "object" && "code" in body && typeof body.code === "string") {
    error.code = body.code
    if (body.code === "pack-transfer" && "reason" in body) {
      const reason = TRANSFER_REASONS.find((r) => r === body.reason)
      const section = "section" in body ? PACK_SECTIONS.find((s) => s === body.section) : undefined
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
    if (body.code === "pack-palette-full") error.message = t("packs.paletteFull")
    if (body.code === "pack-palette-tag") error.message = t("packs.paletteInvalid")
    if (body.code === "pack-palette-active") error.message = t("packs.paletteActive")
  }
  return error
}
export const responseValue = async <T>(response: Response): Promise<T> => {
  if (!response.ok) throw await responseError(response)
  try {
    return (await response.json()) as T
  } catch {
    throw new Error(`HTTP ${response.status}: invalid JSON`)
  }
}
