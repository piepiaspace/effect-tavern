import type { Writing } from "@effect-tavern/runtime/src/fragment.ts"
import type { Local } from "@effect-tavern/runtime/src/layer.ts"
import { type Key, t } from "./i18n.ts"

export type SwitchKey = "pov" | "echo" | "agency" | "verbosity"
export interface Switch {
  key: SwitchKey
  label: Key
  values: [string | boolean, Key][]
}
export const SWITCHES: Switch[] = [
  {
    key: "pov",
    label: "switches.pov",
    values: [
      ["first", "switches.povFirst"],
      ["second", "switches.povSecond"],
      ["third", "switches.povThird"],
      ["none", "switches.povNone"],
    ],
  },
  {
    key: "echo",
    label: "switches.echo",
    values: [
      [true, "switches.echoOn"],
      [false, "switches.echoOff"],
    ],
  },
  {
    key: "agency",
    label: "switches.agency",
    values: [
      ["strict", "switches.agencyStrict"],
      ["free", "switches.agencyFree"],
    ],
  },
  {
    key: "verbosity",
    label: "switches.verbosity",
    values: [
      ["concise", "switches.verbosityConcise"],
      ["medium", "switches.verbosityMedium"],
      ["detailed", "switches.verbosityDetailed"],
    ],
  },
]
/** Whether a switch is moot: with no player in the fiction (`pov: none`), echo and agency drop (layer.ts `compile`). */
export const moot = (key: SwitchKey, w: Writing | undefined): boolean =>
  (key === "echo" || key === "agency") && w?.pov === "none"
/** The value a press leaves: pressing the set value unsets it. */
export const pressing = (key: SwitchKey, w: Writing | undefined, v: string | boolean): string | boolean | undefined =>
  v === w?.[key] ? undefined : v
export const chosen = (w: Writing | undefined): string[] => {
  const choices: string[] = []
  for (const s of SWITCHES) {
    const selected = s.values.find(([value]) => value === w?.[s.key])
    if (selected && !moot(s.key, w)) choices.push(t(selected[1]))
  }
  return choices.length ? choices : [t("switches.followCard")]
}

export const writingLine = (
  view: { id: string; layer: { switches: { value: Writing } } } | null | undefined,
  locals: Readonly<Record<string, Local>>,
  card: string | null,
) => {
  const fallback = card ? locals[card]?.switches : undefined
  return chosen(view && view.id === card ? view.layer.switches.value : fallback)[0]
}
