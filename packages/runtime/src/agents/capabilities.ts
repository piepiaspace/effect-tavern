import { Rejected } from "../rejected.ts"
import type { CapabilityPack, WorkContract } from "./definition.ts"
import type { ResolvedAgent } from "./resolve.ts"

/** The host may subtract resources before the direct tools and sandbox are both assembled. */
export interface InvocationGrants {
  readonly capabilities?: ReadonlySet<CapabilityPack>
}

export const workOf = (role: ResolvedAgent, work: string): WorkContract => {
  if (!Object.hasOwn(role.definition.works, work))
    throw new Rejected({ message: `Unknown work ${work} on ${role.definition.id}` })
  return role.definition.works[work]
}

export function capabilitiesFor(
  role: ResolvedAgent,
  work: WorkContract,
  grants: InvocationGrants = {},
  /** With the optional packs the player has not turned off. */
  optional = false,
): ReadonlySet<CapabilityPack> {
  const result = new Set<CapabilityPack>()
  const external = role.externalMcp.some((mount) => mount.tools.length > 0)
  const overrides = role.delta.packs
  for (const pack of role.definition.capabilities) {
    if (!work.packs.includes(pack.id)) continue
    const on = overrides && Object.hasOwn(overrides, pack.id) ? overrides[pack.id] : undefined
    for (const { kind } of pack.capabilities) {
      if (grants.capabilities && !grants.capabilities.has(kind)) continue
      if (kind === "external") {
        if (!external || on === false) continue
      } else if (pack.enabled !== "required" && !(on ?? (optional || pack.enabled === "default"))) continue
      result.add(kind)
    }
  }
  return result
}
