import { StoredHatId, StoredPersonaId } from "@effect-tavern/runtime/src/ids.ts"
// Decide a checkpoint mutation from the state the current request observes.
import {
  canonicalJson,
  hashBytes,
  normalizedAsset,
  type CheckpointKind,
  deriveStanding,
  type CheckpointConflict,
  type CheckpointMutation,
  type ObjectId,
} from "@effect-tavern/runtime/src/storage.ts"
import { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { Schema } from "effect"
import { Name as PersonaName } from "@effect-tavern/runtime/src/names.ts"
import { decodeStoredLayer } from "@effect-tavern/runtime/src/layer.ts"

interface Version {
  hash: ObjectId
  originEdited?: boolean
}
export interface CheckpointState {
  working: Version
  anchor: Version & { updatedAt: number | null }
  rev?: string
}

export function decideCheckpoint(
  state: CheckpointState,
  request: CheckpointMutation,
  now: number,
  conflict?: CheckpointConflict,
) {
  const { working, anchor, rev } = state
  if (request.expectedWorkingHash !== working.hash || request.expectedAnchorHash !== anchor.hash || request.rev !== rev)
    return {
      code: "checkpoint-changed",
      standing: deriveStanding(working.hash, anchor),
      ...(rev !== undefined && { rev }),
    } as const
  if (working.hash === anchor.hash) return { action: "unchanged" } as const
  if (request.action === "pin") return { action: "pin", ...working, updatedAt: now } as const
  if (conflict) return { code: "checkpoint-conflict", conflict } as const
  return { action: "revert", hash: anchor.hash, originEdited: anchor.originEdited } as const
}

export { CheckpointRefused } from "./errors.ts"

export const decodeStoredHat = Schema.decodeUnknownSync(Hat.mapFields((fields) => ({ ...fields, id: StoredHatId })))
export const checkpointPersona = Schema.decodeUnknownSync(
  Schema.Struct({ id: StoredPersonaId, name: PersonaName, text: Schema.String }),
)
export function checkpointValue(kind: CheckpointKind, value: unknown) {
  const decoded =
    kind === "hat"
      ? decodeStoredHat(value)
      : kind === "pack"
        ? decodeStoredLayer(value)
        : kind === "persona"
          ? checkpointPersona(value)
          : value
  return normalizedAsset(kind, decoded)
}
export function checkpointObject(value: unknown) {
  const body = canonicalJson(value)
  const bytes = new TextEncoder().encode(body)
  return { body, hash: hashBytes(bytes), size: bytes.length }
}
