// One item of a card or of a writing pack switched on or off.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { CardRow } from "@effect-tavern/runtime/src/library.ts"
import type { Data } from "./data.ts"
import { InvalidRequest } from "./errors.ts"
import type { Shelf } from "./shelf.ts"

type Toggle = { kind: "entries" | "fiction" | "products" | "lexicon"; id: string; enabled: boolean }

export const toggles = (data: Data, cards: Pick<Shelf, "edit">) => {
  /** One item of a card or a pack on or off, through the card gate for a card; the owner as it now stands, also when
   *  the item already was as asked. */
  function toggle(kind: "card", id: string, change: Toggle): { ok: true; card: CardRow }
  function toggle(kind: "pack", id: string, change: Toggle): { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer }
  function toggle(
    kind: "card" | "pack",
    id: string,
    change: Toggle,
  ): { ok: true; card: CardRow } | { ok: true; pack: Layer } {
    // the wire still names a theater toggle `products` (api.ts TogglePayload)
    const key =
      change.kind === "products" ? "theaters" : kind === "card" && change.kind === "entries" ? "lore" : change.kind
    const update = <O extends Card | Layer>(owner: O) => {
      const source: Partial<
        Record<typeof key, readonly { id: string; tag?: string; on?: boolean; enabled?: boolean }[]>
      > = owner
      const items = source[key]
      const target = items?.find((item) => item.id === change.id)
      if (!target || !items) throw new InvalidRequest({ message: `no ${key} item ${change.id}` })
      const flag = key === "theaters" ? "on" : "enabled"
      const exclusiveTag = kind === "pack" && key === "entries" && change.enabled ? target.tag : undefined
      let dirty = false
      const next = items.map((item) => {
        if (item === target) {
          if ((item[flag] ?? true) === change.enabled) return item
          dirty = true
          return { ...item, [flag]: change.enabled }
        }
        if (exclusiveTag && item.tag === exclusiveTag && item.enabled !== false) {
          dirty = true
          return { ...item, enabled: false }
        }
        return item
      })
      return dirty ? { ...owner, [key]: next } : owner
    }
    if (kind === "card") return { ok: true, card: cards.edit(CardId.make(id), update) }
    return data.packs.edit([id], false, ([pack]) => {
      const changed = update(pack)
      return { write: changed === pack ? [] : [changed], result: { ok: true as const, pack: changed } }
    })
  }
  return toggle
}
