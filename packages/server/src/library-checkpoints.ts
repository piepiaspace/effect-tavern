// The checkpoints wire: a working row read against its anchor (`get`), and a pin or a revert of it (`mutate`, as
// checkpoint.ts `decideCheckpoint` decides). A revert writes the anchored value back through the gate of its kind: the
// shelf for a card, the hat check for a hat (a name another hat holds refuses it), the layer decoder for a pack.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { decodeStoredLayer } from "@effect-tavern/runtime/src/layer.ts"
import type { Origin } from "@effect-tavern/runtime/src/library.ts"
import { bundleAssetPaths } from "@effect-tavern/runtime/src/media.ts"
import { deriveStanding, type CheckpointKind, type CheckpointMutation } from "@effect-tavern/runtime/src/storage.ts"
import {
  checkpointObject,
  checkpointPersona,
  CheckpointRefused,
  checkpointValue,
  decideCheckpoint,
  decodeStoredHat,
} from "./checkpoint.ts"
import { requireRow, type Step } from "./sqlite-batch.ts"
import type { Data } from "./data.ts"
import { readInput } from "./request-input.ts"
import { Refused, type shelf } from "./shelf.ts"

export const checkpointsWire = ({
  data,
  cards,
  checkedHat,
}: {
  data: Data
  cards: Pick<ReturnType<typeof shelf>, "restore">
  checkedHat: (value: unknown, decode: (u: unknown) => Hat) => Hat
}) => {
  const readCheckpoint = (kind: CheckpointKind, id: string) => {
    const saved = data.checkpoints.read(kind, id)
    if (!saved) {
      if (kind === "card")
        throw new Refused({ code: "no-card", message: `no editable ${kind} for card ${id}`, status: 404 })
      throw new CheckpointRefused({ detail: { code: "no-checkpoint" } })
    }
    const object = checkpointObject(checkpointValue(kind, saved.value))
    const rev = kind === "card" ? object.hash : undefined
    const state = { working: { hash: object.hash, originEdited: !!saved.origin?.edited }, anchor: saved.anchor, rev }
    const status = { standing: deriveStanding(object.hash, saved.anchor), ...(rev !== undefined && { rev }) }
    return { held: saved.held, pin: saved.pin, object, state, status, origin: saved.origin, value: saved.value }
  }
  const revert = (
    kind: CheckpointKind,
    id: string,
    value: unknown,
    origin: Origin | undefined,
    edited: boolean,
    guard: Step[],
    anchor: string,
  ) => {
    switch (kind) {
      case "card": {
        const { edited: _edited, ...source } = origin ?? { via: "file" as const }
        cards.restore(value, { ...source, ...(edited && { edited: true }) }, guard, anchor)
        break
      }
      case "hat": {
        const h = checkedHat(value, decodeStoredHat)
        const name = h.name.trim()
        const taken = name && data.hats.list().find((other) => other.id !== id && other.name.trim() === name)
        if (taken)
          throw new CheckpointRefused({
            detail: {
              code: "checkpoint-conflict",
              conflict: { reason: "hat-name-taken", name: h.name, takenByHatId: taken.id },
            },
          })
        data.hats.put(h, guard)
        break
      }
      case "pack":
        data.packs.put(readInput(decodeStoredLayer, value), undefined, guard)
        break
      case "persona":
        data.personas.put(checkpointPersona(value), guard)
        break
    }
  }
  const named = (kind: CheckpointKind, id: string, key: string) => {
    const a = data.checkpoints.named(kind, id, key)[0]
    if (!a) throw new CheckpointRefused({ detail: { code: "no-checkpoint" } })
    return a
  }
  const current = (kind: CheckpointKind, id: string, rev: string) => {
    const row = readCheckpoint(kind, id)
    if (row.object.hash !== rev) throw new CheckpointRefused({ detail: { code: "checkpoint-changed", ...row.status } })
    return row
  }
  return {
    anchors: (kind: CheckpointKind, id: string) => data.checkpoints.named(kind, id),
    anchor: (kind: CheckpointKind, id: string, key: string) => {
      const anchor = named(kind, id, key)
      return { anchor, value: data.checkpoints.body(anchor.hash) }
    },
    createAnchor: (kind: CheckpointKind, id: string, name: string, rev: string) => {
      const { held, object, origin, value } = current(kind, id, rev)
      return data.checkpoints.create(
        kind,
        id,
        name,
        object,
        !!origin?.edited,
        held,
        kind === "card" ? bundleAssetPaths((value as Card).catalogs) : [],
      )
    },
    renameAnchor: (kind: CheckpointKind, id: string, key: string, name: string) =>
      data.checkpoints.rename(named(kind, id, key), name),
    deleteAnchor: (kind: CheckpointKind, id: string, key: string) => {
      data.checkpoints.remove(named(kind, id, key))
      return { ok: true as const }
    },
    restoreAnchor: (kind: CheckpointKind, id: string, key: string, rev: string) => {
      const { held, origin } = current(kind, id, rev)
      const a = named(kind, id, key)
      revert(kind, id, data.checkpoints.body(a.hash), origin, a.originEdited, [held, data.checkpoints.exists(a)], a.id)
      return readCheckpoint(kind, id).status
    },
    get: (kind: CheckpointKind, id: string) => readCheckpoint(kind, id).status,
    mutate: (kind: CheckpointKind, id: string, request: CheckpointMutation) => {
      const { held, pin, object, state, status, origin, value } = readCheckpoint(kind, id)
      const decision = decideCheckpoint(state, request, Date.now())
      if (decision.code) throw new CheckpointRefused({ detail: decision })
      if (decision.action === "unchanged") return status
      const guard = [
        held,
        requireRow(
          "asset-changed",
          "select 1 from anchor where kind=? and entity_id=? and is_pin=1 and hash=?",
          kind,
          id,
          state.anchor.hash,
        ),
      ]
      if (decision.action === "pin") {
        data.checkpoints.pin(
          kind,
          id,
          object,
          !!origin?.edited,
          decision.updatedAt,
          state.anchor?.hash,
          kind === "card" ? bundleAssetPaths((value as Card).catalogs) : undefined,
          guard,
        )
        const anchor = { hash: object.hash, updatedAt: decision.updatedAt, originEdited: !!origin?.edited }
        return { standing: deriveStanding(object.hash, anchor), ...(state.rev !== undefined && { rev: state.rev }) }
      }
      revert(kind, id, data.checkpoints.body(decision.hash), origin, !!decision.originEdited, guard, pin)
      return readCheckpoint(kind, id).status
    },
  }
}
