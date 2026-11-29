// Decide a checkpoint mutation from the state the current request observes.
import {
  canonicalJson,
  hashBytes,
  type CheckpointKind,
  deriveStanding,
  type CheckpointConflict,
  type CheckpointMutation,
  type ObjectId,
} from "@effect-tavern/runtime/src/storage.ts"
import { Hat, normalizeHatDelivery } from "@effect-tavern/runtime/src/fragment.ts"
import { Schema } from "effect"
import { Name as PersonaName } from "@effect-tavern/runtime/src/names.ts"
import { decodeLayer } from "@effect-tavern/runtime/src/layer.ts"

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

type Decision = ReturnType<typeof decideCheckpoint>
export class CheckpointRefused extends Error {
  constructor(readonly detail: Extract<Decision, { code: string }> | { code: "no-checkpoint" }) {
    super(detail.code)
  }
}

const decodeHat = Schema.decodeUnknownSync(Hat)
export const checkpointPersona = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, name: PersonaName, text: Schema.String }),
)
// Optional asset switches default to true. Equal settings share a content hash on both sides of a pin.
function toggleDefaults(value: unknown, collections: string[]) {
  if (!value || typeof value !== "object") return value
  const result: Record<string, unknown> = { ...value }
  for (const key of collections) {
    const list = result[key]
    const flag = key === "products" ? "on" : "enabled"
    if (Array.isArray(list))
      result[key] = list.map((item) => {
        if (item[flag] !== true) return item
        const { [flag]: _flag, ...rest } = item
        return rest
      })
  }
  return result
}
// The same JSON projection seeds old libraries, anchors new assets, and measures edits.
export function checkpointValue(kind: CheckpointKind, value: unknown) {
  switch (kind) {
    case "card":
      return toggleDefaults(value, ["lore", "fiction", "lexicon", "products"])
    case "hat":
      return normalizeHatDelivery(decodeHat(value))
    case "pack":
      return toggleDefaults(decodeLayer(value), ["entries", "lexicon", "products"])
    case "persona":
      return checkpointPersona(value)
  }
}
export function checkpointObject(value: unknown) {
  const body = canonicalJson(value)
  const bytes = new TextEncoder().encode(body)
  return { body, hash: hashBytes(bytes), size: bytes.length }
}
