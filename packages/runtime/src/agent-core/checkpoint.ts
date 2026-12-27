import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js"
import { canonicalJson } from "../canonical-json.ts"
import type { AgentCheckpoint } from "./types.ts"

export const argsFingerprint = (input: unknown): string => bytesToHex(sha256(utf8ToBytes(canonicalJson(input))))

/** Strip prototypes and prove the value is serializable before crossing a persistence adapter. */
export const serializableCheckpoint = (checkpoint: AgentCheckpoint): AgentCheckpoint =>
  JSON.parse(JSON.stringify(checkpoint)) as AgentCheckpoint

/** Message history is already in the chat call trace. Persist only suspension state + zone boundaries, then rehydrate. */
export const persistedCheckpoint = (checkpoint: AgentCheckpoint) => ({
  runId: checkpoint.runId,
  generation: checkpoint.generation,
  step: checkpoint.step,
  reserve: checkpoint.reserve,
  slots: checkpoint.slots,
  queuedSteering: checkpoint.queuedSteering,
  queuedFollowUp: checkpoint.queuedFollowUp,
  ...(checkpoint.zoneBounds && { zoneBounds: checkpoint.zoneBounds }),
})
