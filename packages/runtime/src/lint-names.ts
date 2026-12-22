import { hasCardPersona, personaName, type Card } from "./card.ts"
import { cardTextSlots } from "./card-slots.ts"
import { STATE_HOLE } from "./cond.ts"
import type { Diagnostic } from "./lint.ts"
import { holes, isManagedName, USER_NAME } from "./names.ts"

export const lintNames = (card: Card): Diagnostic[] => {
  const diagnostics: Diagnostic[] = []
  const noPlayer = card.hasPlayerCharacter === false
  if (card.persona) {
    if (!hasCardPersona(card)) {
      diagnostics.push({
        rule: "empty-persona",
        level: "error",
        path: "persona",
        message: "give the player character a name or a profile",
      })
    } else if (noPlayer) {
      diagnostics.push({
        rule: "persona-without-player",
        level: "warn",
        path: "persona",
        message: "hasPlayerCharacter is false, so persona is never used",
      })
    }
  }
  if (card.names && Object.hasOwn(card.names, USER_NAME)) {
    diagnostics.push({
      rule: "reserved-name",
      level: "error",
      path: "names.user",
      message: "move the player character's name to persona.name",
    })
  }

  let referencesUser = false
  for (const [path, text] of cardTextSlots(card, { includePersona: !noPlayer })) {
    for (const key of holes(text.replace(STATE_HOLE, ""))) {
      if (isManagedName(key)) {
        referencesUser = true
        if (noPlayer) {
          diagnostics.push({
            rule: "unbound-user",
            level: "warn",
            path,
            message: "{{user}} cannot be bound when hasPlayerCharacter is false",
          })
        }
      } else if (!Object.hasOwn(card.names ?? {}, key)) {
        diagnostics.push({
          rule: "unfilled-name",
          level: "warn",
          path,
          message: `{{${key}}} has no default in the card's names`,
          hint: "give it in `names`; a pack or the player can still override it",
        })
      }
    }
  }
  if (referencesUser && !noPlayer && hasCardPersona(card) && !personaName(card.persona)) {
    diagnostics.push({
      rule: "unnamed-persona",
      level: "warn",
      path: "persona",
      message: "the card's default persona has no name, so {{user}} remains unbound while it is active",
    })
  }
  return diagnostics
}
