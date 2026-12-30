// The companions that ship beside the four roles the tavern runs on. Its own module, outside the barrel: a caller that
// compiles prompts or runs a turn never runs one, so it does not carry them.
import { ILLUSTRATE, STAGE_ROLE, VOICE } from "../context-engine/prompts.ts"
import { additions, BUILTIN_AGENTS, hat, input, inspect, pack, prompt, structured } from "./builtin.ts"
import type { AgentDefinition } from "./definition.ts"

/** A media companion: it reads a landed scene and has the player's outside tools make something of it. With no tool
 *  granted, or no model, it does nothing and asks for nothing. */
const mediaCompanion = (id: string, name: string, description: string, craft: string): AgentDefinition => ({
  id,
  name,
  description,
  knowledge: [],
  capabilities: [inspect, pack("external", "MCP tools", "required", "external")],
  works: {
    media: structured(
      { needs: ["tools"], prefers: ["structured"], cost: "balanced" },
      prompt(
        input("base", STAGE_ROLE),
        { kind: "literal", text: craft, role: "system", zone: "static" },
        additions,
        input("standing"),
        hat("review.head"),
        input("reference"),
        input("scene"),
        input("task"),
      ),
      "oneshot",
      ["inspect", "external"],
      6,
    ),
  },
})

/** Roles that stay dormant until the player sets one up. */
export const COMPANION_AGENTS: readonly AgentDefinition[] = [
  mediaCompanion("companion:illustrator", "Illustrator", "Has an outside tool draw the scene.", ILLUSTRATE),
  mediaCompanion("companion:voice", "Voice", "Has an outside tool speak the scene.", VOICE),
]
/** Every role that is no card's. */
export const HOUSE_AGENTS: readonly AgentDefinition[] = [...BUILTIN_AGENTS, ...COMPANION_AGENTS]
