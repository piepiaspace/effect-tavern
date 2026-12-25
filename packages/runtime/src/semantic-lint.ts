// The lint of what an author tells a model that no turn has run yet (#375): an on-demand entry's `judge` and `summary`,
// and a state field's `x-prompt`. Each reads well-formed words for a sign that they say something else than their reader
// takes them for. A sign is no proof, so every one is a warning the author may leave standing.
import type { Card } from "./card.ts"
import type { Diagnostic } from "./lint.ts"
import { policy } from "./lore.ts"
import type { CompiledState } from "./state.ts"

const ASKS = /[?？是否能会有]|^(?:whether|is|are|does|do|can|could|would|should|has|have)\b/iu
const TRIGGERS = /当.{0,30}(?:提到|说|出现|触发)|trigger\s+when|when\s+the\s+user\s+mentions/iu
/** Words that keep a value, or that fix the moment it is read at. */
const ANCHORED = /unchanged|keep|same|保持|不变|未提及|没提|结束时|之后的|当前|此刻的|at the end of|after this scene/iu
const SHORT = 12

const warn = (rule: string, path: string, message: string): Diagnostic => ({ rule, level: "warn", path, message })

const loreLint = (card: Card): Diagnostic[] =>
  card.lore.flatMap((e) => {
    const { activation, access } = policy("card", e)
    if (e.enabled === false || activation === "always" || !access.model) return []
    const [judge, summary] = [e.judge?.trim(), e.summary?.trim()]
    const out: Diagnostic[] = []
    if (judge && !ASKS.test(judge))
      out.push(
        warn(
          "lore-judge-not-question",
          `lore.${e.id}.judge`,
          "on-demand judge may not be phrased as a yes/no relevance question",
        ),
      )
    if (summary && TRIGGERS.test(summary))
      out.push(
        warn(
          "lore-summary-risk",
          `lore.${e.id}.summary`,
          "summary describes trigger mechanics; describe the knowledge this entry contains",
        ),
      )
    else if (summary && summary === e.title?.trim())
      out.push(
        warn(
          "lore-summary-risk",
          `lore.${e.id}.summary`,
          "summary repeats its title; describe the entry's content or scope",
        ),
      )
    return out
  })

const promptLint = (compiled: CompiledState, place: (pointer: string) => string): Diagnostic[] =>
  compiled.listFields().flatMap(({ pointer, annotations }) => {
    const prompt = annotations.prompt?.trim()
    return prompt && prompt.length < SHORT && !ANCHORED.test(prompt)
      ? [
          warn(
            "state-prompt-baseline",
            `${place(pointer)}.x-prompt`,
            "short state prompt may omit the instruction to keep the current value when the turn does not mention a change",
          ),
        ]
      : []
  })

/** `place` names a field's node in the card. */
export const semanticLint = (card: Card, compiled: CompiledState, place: (pointer: string) => string): Diagnostic[] => [
  ...loreLint(card),
  ...promptLint(compiled, place),
]
