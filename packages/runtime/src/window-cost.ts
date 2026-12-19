// What every narrate request at a path carries beside its history before the turn's own lookup runs (#350): the first
// of the window's two readings. The cut a turn's lookup stands on (which window-resident entries still hold, which notes
// have left the window) cannot wait for what that lookup recalls, so it is cut to a budget over the standing cost alone:
// the assembly's texts, the hat narrate wears, and what the path holds whatever the turn looks up (its permanent
// deliveries, the state's text, the active storybook). Once the request is assembled the cut is read again over its
// whole cost (composition.ts `nonHistoryTokens`), and only ever tightens (derived.ts `window`). A model that declares no
// context is not bound by either (budget.ts), so the two readings then agree.
import { NARRATIVE_PARAM_DESCRIPTION, NARRATIVE_TOOL_DESCRIPTION } from "@effect-tavern/provider/src/deliver.ts"
import type { Assembly } from "./assembly.ts"
import type { WindowBudget, WindowView } from "./budget.ts"
import type { Hat } from "./fragment.ts"
import type { NodeId } from "./ids.ts"
import { tokens } from "./tokens.ts"

/** Where a story's window comes from: the budget at what a request carries beside its history (the narrate model's and
 *  the player's, budget.ts `windowBudget`), and the hat narrate wears, whose texts ride every request. */
export interface WindowSource {
  readonly budget: (nonHistory: number) => WindowBudget
  readonly hat: () => Hat | undefined
}

/** A window cut on a path (derived.ts `window`) as it is read (budget.ts `WindowView`). */
export const windowView = (
  w: { readonly budget: WindowBudget; readonly tokens: number; readonly outside: number; readonly cutAfter?: NodeId },
  over: "standing" | "request",
): Required<WindowView> => ({
  budget: w.budget,
  cut: { tokens: w.tokens, outside: w.outside, ...(w.cutAfter !== undefined && { cutAfter: w.cutAfter }), over },
})

const cost = (texts: readonly (string | undefined)[]) => {
  const kept = texts.filter((t): t is string => !!t)
  return kept.length ? tokens(kept.join("\n")) : 0
}

const assemblyCost = new WeakMap<Assembly, number>()
/** The assembly's own texts: the frame and its persona, the standing entries, the tail and the card's fiction, each as
 *  written (a `when` one waits on counted as met). */
const assemblyTokens = (A: Assembly) => {
  const hit = assemblyCost.get(A)
  if (hit !== undefined) return hit
  const { frame, standing, tail } = A.resolved
  const total = cost([
    ...frame.flatMap((f) => [f.text, f.persona?.name, f.persona?.text]),
    ...standing.map((s) => s.text),
    ...tail.map((t) => t.text),
    ...A.prepared.card.fiction.map((f) => f.text),
  ])
  assemblyCost.set(A, total)
  return total
}

const hatCost = new WeakMap<Hat, number>()
/** A hat's narrate slots and, under tool delivery, its delivery tool's wording (the harness's where it keeps none). */
const hatTokens = (hat: Hat) => {
  const hit = hatCost.get(hat)
  if (hit !== undefined) return hit
  const slots = hat.narrate ? [hat.narrate.lead, hat.narrate.head, hat.narrate.turn, hat.narrate.tail] : []
  const tool = hat.deliver === "tool"
  const total = cost([
    ...slots.flatMap((s) => s ?? []).flatMap((m) => [m.text, m.reasoning, "toolInput" in m ? m.toolInput : undefined]),
    ...(tool ? [hat.tool?.name, hat.tool?.description?.trim() || NARRATIVE_TOOL_DESCRIPTION] : []),
    ...(tool ? [hat.tool?.param?.trim() || NARRATIVE_PARAM_DESCRIPTION] : []),
  ])
  hatCost.set(hat, total)
  return total
}

/** The standing cost at a path: the assembly's texts, the hat's, and what the path holds whatever the turn looks up. */
export const standingTokens = (
  A: Assembly,
  hat: Hat | undefined,
  at: {
    readonly told: readonly { readonly title: string; readonly text: string }[]
    readonly stateText: string | undefined
    readonly storybook: readonly { readonly title: string; readonly text: string }[]
  },
) =>
  assemblyTokens(A) +
  (hat ? hatTokens(hat) : 0) +
  cost([...at.told.flatMap((d) => [d.title, d.text]), at.stateText, ...at.storybook.flatMap((k) => [k.title, k.text])])
