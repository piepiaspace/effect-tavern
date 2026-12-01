import type { HatId, PackId, PersonaId, ProductId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
// Editable asset IDs must also work on phones connected over plain HTTP.
let made = 0
export function newId(kind: "hat"): HatId
export function newId(kind: "pack"): PackId
export function newId(kind: "persona"): PersonaId
export function newId(kind: "provider"): ProviderId
export function newId(kind: "th"): ProductId
export function newId(kind: string): string
export function newId(kind: string): string {
  return `${kind}-${Date.now().toString(36)}${(made++).toString(36)}`
}
