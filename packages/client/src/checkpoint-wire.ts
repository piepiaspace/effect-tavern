// The checkpoints over the wire (library-checkpoints.ts): a working asset against its snapshot, and the milestones named
// beside it. What a write expected and did not find is an answer of its own and not a failure: the asset changed since
// it was read, or what would come back clashes with another.
import type { CheckpointStatus } from "@effect-tavern/runtime/src/api.ts"
import type {
  CheckpointConflict,
  CheckpointKind,
  CheckpointMutation,
  CheckpointStanding,
  NamedAnchor,
} from "@effect-tavern/runtime/src/storage.ts"
import { normalizedAsset, revisionHash } from "@effect-tavern/runtime/src/storage.ts"
import { registry } from "./atom.ts"
import { hats, packs, personas } from "./library.ts"
import { responseError, responseValue } from "./response.ts"
import { req, request } from "./route.ts"

type Refusal =
  | ({ ok: false; code: "checkpoint-changed" } & CheckpointStatus)
  | { ok: false; code: "checkpoint-conflict"; conflict: CheckpointConflict }
type Outcome<T> = ({ ok: true } & T) | Refusal

const settled = async <T extends object>(answer: Promise<Response>): Promise<Outcome<T>> => {
  const res = await answer
  if (res.ok) return { ok: true, ...(await responseValue<T>(res)) }
  if (res.status !== 409) throw await responseError(res)
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as {
    code?: unknown
    standing?: CheckpointStanding
    rev?: string
    conflict?: CheckpointConflict
  } | null
  if (body?.code === "checkpoint-changed" && body.standing)
    return {
      ok: false,
      code: "checkpoint-changed",
      standing: body.standing,
      ...(body.rev !== undefined && { rev: body.rev }),
    }
  if (body?.code === "checkpoint-conflict" && body.conflict)
    return { ok: false, code: "checkpoint-conflict", conflict: body.conflict }
  throw await responseError(res)
}

export const fetchCheckpoint = (kind: CheckpointKind, id: string, signal?: AbortSignal): Promise<CheckpointStatus> =>
  req("GET /checkpoints/:kind/:id", { params: { kind, id }, signal })

export const mutateCheckpoint = (kind: CheckpointKind, id: string, body: CheckpointMutation) =>
  settled<CheckpointStatus>(request("POST /checkpoints/:kind/:id", { params: { kind, id }, payload: body }))

/** The asset's milestones, the newest first. */
export const fetchAnchors = (kind: CheckpointKind, id: string, signal?: AbortSignal): Promise<readonly NamedAnchor[]> =>
  req("GET /anchors/:kind/:id", { params: { kind, id }, signal })

/** `rev` here and in `restoreAnchor` is the hash of the working asset as it was read, whatever its kind. */
export const createAnchor = (kind: CheckpointKind, id: string, body: { name: string; rev: string }) =>
  settled<NamedAnchor>(request("POST /anchors/:kind/:id", { params: { kind, id }, payload: body }))

export const deleteAnchor = (kind: CheckpointKind, id: string, anchor: string) =>
  req("DELETE /anchors/:kind/:id/:anchor", { params: { kind, id, anchor } })

export const restoreAnchor = (kind: CheckpointKind, id: string, anchor: string, body: { rev: string }) =>
  settled<CheckpointStatus>(
    request("POST /anchors/:kind/:id/:anchor/restore", { params: { kind, id, anchor }, payload: body }),
  )

const ROWS = { pack: packs, persona: personas, hat: hats }
/** The revision of the row this client holds, which is the one its editor shows; none when it holds none. */
export const shownRevision = (kind: keyof typeof ROWS, id: string): string | undefined => {
  const row = registry.get(ROWS[kind] as typeof packs).find((r) => r.id === id)
  return row && revisionHash(normalizedAsset(kind, row))
}
